// The GitOps PublisherPort (frozen in @hobo/cd ports): a Camp in publisher
// mode converges when its Set is committed to Git and the engine reports the
// committed revision applied and healthy.
//
// publish: render (byte-stable) → read the branch head and current files →
//   no change: return the head (idempotent) → else one commit on top of the
//   head; if the branch moved, retry once from the new head.
// observe: read the engine's status API (never the publisher's own claim).

import { create } from "@bufbuild/protobuf";
import {
	type CdContext,
	type CredentialResolver,
	type OtelMetricPoint,
	type Outcome,
	type PublisherPort,
	type ReasonRecord,
	ReasonRecordSchema,
	type ReconcileObservationRecord,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	ResourceObservationSchema,
	type SetRecord,
	type TelemetrySink,
} from "@hobo/cd-core";
import type { HttpTransport } from "@hobo/core";
import { collectUnique } from "@hobo/core/collect-unique";
import { GitHost, GitopsEngine } from "./_generated/gitops_pb.js";
import { changesAtRef, type PublicationChanges } from "./changes.js";
import type { PublisherConfig } from "./config.js";
import { ENGINE_CREDENTIAL_SCOPE } from "./engines/index.js";
import {
	type EngineTarget,
	observeTarget,
	targetRef,
} from "./engines/target.js";
import { GitopsError } from "./errors.js";
import {
	createGitHostClient,
	GIT_CREDENTIAL_SCOPE,
	type PullRequestInfo,
} from "./hosts/index.js";
import { token } from "./http.js";
import { k8sName, renderPublication } from "./render.js";

export type GitopsPublisherOptions = Readonly<{
	config: PublisherConfig;
	http: HttpTransport;
	credentials: CredentialResolver;
	telemetry?: TelemetrySink;
	pullRequests?: Readonly<{ branchPrefix: string }>;
	changesFor?: (
		set: SetRecord,
	) => PublicationChanges | Promise<PublicationChanges>;
	engineTarget?: (set: SetRecord) => EngineTarget;
	triggerSync?: boolean;
}>;

// domain-view:
export interface GitopsPublisher extends PublisherPort {
	published(
		input: Parameters<PublisherPort["publish"]>[0],
		ctx: CdContext,
	): Promise<Outcome<Readonly<{ revision?: string; landed?: boolean }>>>;
	observe(
		input: Parameters<PublisherPort["observe"]>[0] &
			Readonly<{ landed?: boolean; readOnly?: boolean }>,
		ctx: CdContext,
	): Promise<ReconcileObservationRecord>;
}

type Publication = Readonly<{
	revision: string;
	outcome: "committed" | "unchanged" | "pull-request";
}>;

type PullRequestVerdict =
	| Readonly<{ merged: string }>
	| Readonly<{ status: ReconcileStatus; error: GitopsError }>;

function mergeRevision(pull: PullRequestInfo): string {
	if (pull.mergeCommitSha) return pull.mergeCommitSha;
	throw new GitopsError(
		"gitops-host-response-invalid",
		`merged pull request ${pull.url} has no merge commit`,
	);
}

function closedPullRequest(pull: PullRequestInfo): GitopsError {
	return new GitopsError(
		"gitops-pull-request-closed",
		`pull request ${pull.url} was closed without merging`,
	);
}

function engineLabel(engine: GitopsEngine): string {
	switch (engine) {
		case GitopsEngine.ARGO_CD:
			return "argo-cd";
		case GitopsEngine.FLUX:
			return "flux";
		default:
			return "engine";
	}
}

function hostLabel(host: GitHost): string {
	switch (host) {
		case GitHost.GITHUB:
			return "github";
		case GitHost.GITLAB:
			return "gitlab";
		case GitHost.GITEA:
			return "gitea";
		case GitHost.BITBUCKET:
			return "bitbucket";
		default:
			return "host";
	}
}

export function publisherTarget(config: PublisherConfig): string {
	const r = config.repository;
	return `${engineLabel(config.engine)}:${hostLabel(r.host)}:${r.repository}@${r.branch}/${r.pathPrefix}`;
}

export function reason(error: GitopsError, subject: string): ReasonRecord {
	return create(ReasonRecordSchema, {
		code: error.code,
		message: error.message,
		remediation: error.remediation,
		subject,
	});
}

function hostError<Thrown>(error: Thrown): GitopsError {
	return error instanceof GitopsError
		? error
		: new GitopsError(
				"gitops-host-unavailable",
				error instanceof Error ? error.message : String(error),
			);
}

function commitMessage(set: SetRecord): string {
	return [
		`hobo: publish set ${set.setId} to camp ${set.campId}`,
		"",
		`hobo-set: ${set.setId}`,
		`hobo-camp: ${set.campId}`,
		`hobo-build: ${set.buildId}`,
		`hobo-content-hash: ${set.contentHash}`,
		"",
	].join("\n");
}

export function createGitopsPublisher(
	options: GitopsPublisherOptions,
): GitopsPublisher {
	const { config, http, credentials } = options;
	if (options.triggerSync && config.engine !== GitopsEngine.ARGO_CD)
		throw new GitopsError(
			"gitops-config-invalid",
			"triggerSync requires an Argo CD publisher config",
		);
	const target = publisherTarget(config);
	const labels = {
		"hobo.gitops.engine": engineLabel(config.engine),
		"hobo.gitops.host": hostLabel(config.repository.host),
	};
	const gitToken = () =>
		token(credentials, config.repository.credentialRef, GIT_CREDENTIAL_SCOPE);
	const engineToken = () =>
		token(credentials, config.endpoint.credentialRef, ENGINE_CREDENTIAL_SCOPE);
	const host = createGitHostClient(config.repository, http, gitToken);

	const metric = async (
		point: Omit<OtelMetricPoint, "unit" | "kind" | "value"> & {
			value?: number;
		},
	) => {
		try {
			await options.telemetry?.metrics([
				{
					kind: "counter",
					unit: "{operation}",
					value: point.value ?? 1,
					name: point.name,
					atMs: point.atMs,
					attributes: point.attributes,
				},
			]);
		} catch {}
	};

	const branchFor = (set: SetRecord, prefix: string) =>
		`${prefix}/${k8sName("camp", set.campId)}/${k8sName("set", set.setId)}`;

	const refusedWhenUnmoved = async <T>(
		last: boolean,
		write: () => Promise<T>,
		unmoved: () => Promise<boolean>,
	): Promise<T> => {
		try {
			return await write();
		} catch (error) {
			if (
				last &&
				error instanceof GitopsError &&
				error.code === "gitops-host-conflict" &&
				error.status === 422 &&
				(await unmoved())
			)
				throw new GitopsError(
					"gitops-host-refused",
					`${error.message}, and the branch did not move`,
					error.status,
				);
			throw error;
		}
	};

	const commitOnce = async (
		changes: PublicationChanges,
		message: string,
		last: boolean,
	): Promise<Publication> => {
		const head = await host.head();
		const files = await changesAtRef(host, head, changes);
		if (files.length === 0) return { revision: head, outcome: "unchanged" };
		const revision = await refusedWhenUnmoved(
			last,
			() => host.commit({ parent: head, message, changes: files }),
			async () => (await host.head()) === head,
		);
		return { revision, outcome: "committed" };
	};

	const existingHead = async (branch: string) => {
		try {
			return await host.head(branch);
		} catch (error) {
			if (
				error instanceof GitopsError &&
				error.code === "gitops-host-not-found"
			)
				return undefined;
			throw error;
		}
	};

	const proposal = async (branch: string) => {
		const existing = await host.findPullRequest(branch);
		if (existing === undefined) return undefined;
		if (existing.state === "closed") throw closedPullRequest(existing);
		return existing.state === "merged"
			? { revision: mergeRevision(existing), merged: true }
			: { revision: await host.head(branch), merged: false };
	};

	const changesOf = async (
		input: Parameters<PublisherPort["publish"]>[0],
	): Promise<PublicationChanges> => {
		const rendered = renderPublication(config, input.set, input.resolved);
		if (options.changesFor === undefined) return { files: rendered.files };
		try {
			return await options.changesFor(input.set);
		} catch (error) {
			if (error instanceof GitopsError) throw error;
			throw new GitopsError(
				"gitops-config-invalid",
				`changesFor failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};

	const proposeOnce = async (
		changes: PublicationChanges,
		message: string,
		branch: string,
		last: boolean,
	): Promise<Publication> => {
		const existing = await proposal(branch);
		if (existing !== undefined)
			return { revision: existing.revision, outcome: "unchanged" };
		const base = await host.head();
		if ((await changesAtRef(host, base, changes)).length === 0)
			return { revision: base, outcome: "unchanged" };
		let start = await existingHead(branch);
		if (start === undefined) {
			await refusedWhenUnmoved(
				last,
				() => host.createBranch({ name: branch, fromSha: base }),
				async () => (await existingHead(branch)) === undefined,
			);
			start = base;
		}
		const parent = start;
		const files = await changesAtRef(host, parent, changes);
		const revision =
			files.length === 0
				? parent
				: await refusedWhenUnmoved(
						last,
						() => host.commit({ parent, message, changes: files, branch }),
						async () => (await host.head(branch)) === parent,
					);
		const [title = message] = message.split("\n", 1);
		await host.openPullRequest({ headBranch: branch, title, body: message });
		return { revision, outcome: "pull-request" };
	};

	const pullRequestVerdict = async (
		branch: string,
	): Promise<PullRequestVerdict | undefined> => {
		try {
			const pull = await host.findPullRequest(branch);
			if (pull === undefined) return undefined;
			if (pull.state === "merged") return { merged: mergeRevision(pull) };
			if (pull.state === "closed")
				return {
					status: ReconcileStatus.BLOCKED,
					error: closedPullRequest(pull),
				};
			return {
				status: ReconcileStatus.CONVERGING,
				error: new GitopsError(
					"gitops-pull-request-open",
					`pull request ${pull.url} is waiting to be merged`,
				),
			};
		} catch (error) {
			const failure = hostError(error);
			return {
				status:
					failure.code === "gitops-credential-missing"
						? ReconcileStatus.BLOCKED
						: ReconcileStatus.CONVERGING,
				error: failure,
			};
		}
	};

	return {
		target,
		async publish(
			input,
			ctx: CdContext,
		): Promise<Outcome<Readonly<{ revision: string }>>> {
			const atMs = ctx.now();
			try {
				if (input.signal.aborted)
					throw new GitopsError(
						"gitops-host-unavailable",
						"publish aborted before start",
					);
				const changes = await changesOf(input);
				const message = commitMessage(input.set);
				const publishOnce = (last: boolean) =>
					options.pullRequests === undefined
						? commitOnce(changes, message, last)
						: proposeOnce(
								changes,
								message,
								branchFor(input.set, options.pullRequests.branchPrefix),
								last,
							);
				let result: Publication;
				try {
					result = await publishOnce(false);
				} catch (error) {
					if (
						!(error instanceof GitopsError) ||
						error.code !== "gitops-host-conflict"
					)
						throw error;
					result = await publishOnce(true);
				}
				await metric({
					name: "hobo.cd.gitops.publishes",
					atMs,
					attributes: {
						...labels,
						outcome: result.outcome,
					},
				});
				return { ok: true, value: { revision: result.revision } };
			} catch (error) {
				const failure = hostError(error);
				await metric({
					name: "hobo.cd.gitops.publishes",
					atMs,
					attributes: { ...labels, outcome: failure.code },
				});
				return { ok: false, reasons: [reason(failure, input.set.campId)] };
			}
		},

		async published(input) {
			try {
				const changes = await changesOf(input);
				const proposed =
					options.pullRequests === undefined
						? undefined
						: await proposal(
								branchFor(input.set, options.pullRequests.branchPrefix),
							);
				if (proposed?.merged === false)
					return { ok: true, value: { revision: proposed.revision } };
				const head = await host.head();
				const missing = await changesAtRef(host, head, changes);
				if (missing.length === 0)
					return {
						ok: true,
						value: proposed
							? { revision: head, landed: true }
							: { revision: head },
					};
				return {
					ok: true,
					value: proposed ? { revision: proposed.revision } : {},
				};
			} catch (error) {
				return {
					ok: false,
					reasons: [reason(hostError(error), input.set.campId)],
				};
			}
		},

		async observe(input, ctx): Promise<ReconcileObservationRecord> {
			const atMs = ctx.now();
			const observedAt = new Date(atMs).toISOString();
			const rendered = renderPublication(config, input.set, null);
			const target = options.engineTarget?.(input.set);
			const ref = targetRef(rendered.engineDocument, target);
			let status: ReconcileStatus;
			let healthy = false;
			let applied = "";
			const reasons: ReasonRecord[] = [];
			try {
				const pull =
					options.pullRequests === undefined || input.landed
						? undefined
						: await pullRequestVerdict(
								branchFor(input.set, options.pullRequests.branchPrefix),
							);
				if (pull !== undefined && "error" in pull) {
					status = pull.status;
					reasons.push(reason(pull.error, input.set.campId));
				} else {
					const verdict = await observeTarget({
						config,
						ref,
						target,
						revision: pull?.merged ?? input.revision,
						triggerSync:
							options.triggerSync === true &&
							!input.readOnly &&
							(target !== undefined || !config.autoSync),
						http,
						token: engineToken,
					});
					healthy = verdict.healthy;
					applied = verdict.appliedRevision;
					status =
						verdict.state === "converged"
							? ReconcileStatus.CONVERGED
							: verdict.state === "blocked"
								? ReconcileStatus.BLOCKED
								: ReconcileStatus.CONVERGING;
					if (verdict.reason !== undefined) {
						reasons.push(
							reason(
								new GitopsError(verdict.reason.code, verdict.reason.message),
								input.set.campId,
							),
						);
					}
				}
			} catch (error) {
				const failure =
					error instanceof GitopsError
						? error
						: new GitopsError(
								"gitops-engine-unobservable",
								error instanceof Error ? error.message : String(error),
							);
				status = ReconcileStatus.BLOCKED;
				reasons.push(reason(failure, input.set.campId));
			}
			await metric({
				name: "hobo.cd.gitops.observations",
				atMs,
				attributes: {
					...labels,
					status: ReconcileStatus[status] ?? "UNSPECIFIED",
				},
			});
			return create(ReconcileObservationRecordSchema, {
				campId: input.set.campId,
				setId: input.set.setId,
				status,
				reasons,
				observedAt,
				resources: [
					create(ResourceObservationSchema, {
						resource: ref.name,
						physicalId: `${ref.apiVersion}/${ref.kind}/${ref.namespace}/${ref.name}`,
						outputsHash: applied,
						healthy,
						kind: ref.kind,
					}),
				],
			});
		},
	};
}

export interface PublisherRegistry {
	/** The publisher for a delivery-policy target name (e.g. `argo-cd`, `flux`). */
	get(name: string): Outcome<PublisherPort>;
	names(): readonly string[];
}

export function createPublisherRegistry(
	publishers: readonly Readonly<{
		config: PublisherConfig;
		port: PublisherPort;
	}>[],
): PublisherRegistry {
	const collected = collectUnique(
		publishers,
		(publisher) => publisher.config.name,
		(first, second) => first.port === second.port,
	);
	if (collected.kind === "conflict")
		throw new GitopsError(
			"gitops-publisher-duplicate",
			`two different publishers are named ${collected.error.key}`,
		);
	const byName = new Map(
		[...collected.entries].map(([name, publisher]) => [name, publisher.port]),
	);
	return {
		get(name) {
			const port = byName.get(name);
			if (port !== undefined) return { ok: true, value: port };
			const failure = new GitopsError(
				"gitops-publisher-unknown",
				`no publisher named ${name}`,
			);
			return { ok: false, reasons: [reason(failure, name)] };
		},
		names: () => [...byName.keys()].sort(),
	};
}
