import { create } from "@bufbuild/protobuf";
import type { EventPosition, JournalQuery } from "@hobo/core";
import {
	type BuildBypassedRecord,
	BuildBypassedRecordSchema,
	BuildOrigin,
	type BuildQualifiedRecord,
	BuildQualifiedRecordSchema,
	type BuildRecord,
	BuildRecordSchema,
	type BuildRetiredRecord,
	BuildRetiredRecordSchema,
	type BuildYankedRecord,
	BuildYankedRecordSchema,
	type RetentionPolicyRecord,
	VerificationVerdict,
} from "../_generated/cd_pb.js";
import { BUILD_SCHEMA, CD_DEFAULTS, CD_EVENTS, CD_STREAMS } from "../events.js";
import { readJournal } from "../journal.js";
import type {
	ArtifactVerifier,
	BuildLedger,
	CdAction,
	CdAuthorizer,
	CdBase,
	CdContext,
	Outcome,
	Refusal,
	TelemetrySink,
} from "../ports.js";
import type { SignedReleases } from "../provenance/signed-releases.js";
import {
	body,
	decode,
	emitCounter,
	iso,
	principalName,
	referencedBuildId,
	stringField,
} from "./journal.js";
import { buildIdentity, parseBuildManifest } from "./manifest.js";
import { BUILD_REASON, reason, refuse, refuseWith } from "./reasons.js";
import {
	type CampDeployments,
	planRetention,
	type RetentionCandidate,
	type RetentionPin,
} from "./retention.js";

export const BUILD_METRIC = Object.freeze({
	recorded: "hobo.cd.build.recorded",
	refused: "hobo.cd.build.refused",
	yanked: "hobo.cd.build.yanked",
	qualified: "hobo.cd.build.qualified",
	bypassed: "hobo.cd.build.bypassed",
	retired: "hobo.cd.build.retired",
	retentionAborted: "hobo.cd.build.retention.aborted",
} as const);

export type BuildLedgerDeps = CdBase & {
	readonly artifacts: ArtifactVerifier;
	readonly telemetry: TelemetrySink;
	readonly authorizer?: CdAuthorizer;
	readonly signedReleases?: SignedReleases;
};

type BuildState = {
	seq: number;
	record?: BuildRecord | undefined;
	yanked?: BuildYankedRecord | undefined;
	retired?: BuildRetiredRecord | undefined;
	qualifications: BuildQualifiedRecord[];
	bypasses: BuildBypassedRecord[];
	unreadable: boolean;
};

const TERMINAL_PROMOTION_EVENTS: ReadonlySet<string> = new Set([
	CD_EVENTS.EnvPromoted,
	CD_EVENTS.EnvPromoteRejected,
	CD_EVENTS.EnvPromoteSuperseded,
	CD_EVENTS.EnvPromoteRolledBack,
]);
const MAX_REASON = 1024;
const CAS_ATTEMPTS = 3;

class RetentionAborted extends Error {}

export function createBuildLedger(deps: BuildLedgerDeps): BuildLedger {
	const index = new Map<string, BuildRecord>();
	let indexedTo: EventPosition | undefined;

	function emit(
		name: string,
		attributes: Readonly<Record<string, string>> = {},
		value = 1,
	): void {
		emitCounter(deps.telemetry, {
			name,
			unit: "{build}",
			atMs: deps.now(),
			attributes: { tenant: deps.tenant, ...attributes },
			value,
		});
	}

	function refused(outcome: Refusal, operation: string): Refusal {
		emit(BUILD_METRIC.refused, {
			operation,
			code: outcome.reasons[0]?.code ?? "",
		});
		return outcome;
	}

	async function load(id: string): Promise<BuildState> {
		const state: BuildState = {
			seq: 0,
			qualifications: [],
			bypasses: [],
			unreadable: false,
		};
		for await (const event of deps.store.read(CD_STREAMS.build(id))) {
			state.seq = event.seq;
			switch (event.type) {
				case CD_EVENTS.BuildRecorded:
					state.record = decode(BuildRecordSchema, event.data);
					state.unreadable ||= state.record === undefined;
					break;
				case CD_EVENTS.BuildYanked:
					state.yanked = decode(BuildYankedRecordSchema, event.data);
					state.unreadable ||= state.yanked === undefined;
					break;
				case CD_EVENTS.BuildRetired:
					state.retired = decode(BuildRetiredRecordSchema, event.data);
					state.unreadable ||= state.retired === undefined;
					break;
				case CD_EVENTS.BuildQualified: {
					const qualified = decode(BuildQualifiedRecordSchema, event.data);
					if (qualified) state.qualifications.push(qualified);
					else state.unreadable = true;
					break;
				}
				case CD_EVENTS.BuildBypassed: {
					const bypassed = decode(BuildBypassedRecordSchema, event.data);
					if (bypassed) state.bypasses.push(bypassed);
					else state.unreadable = true;
					break;
				}
				default:
					break;
			}
		}
		return state;
	}

	async function mutate<T>(
		id: string,
		ctx: CdContext,
		decide: (state: BuildState) => Promise<
			| Outcome<T>
			| Readonly<{
					ok: true;
					value: T;
					append: Readonly<{ type: string; data: unknown; key: string }>;
			  }>
		>,
	): Promise<Outcome<T>> {
		for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
			const state = await load(id);
			const decision = await decide(state);
			if (!decision.ok || !("append" in decision)) return decision;
			try {
				await deps.store.append(
					CD_STREAMS.build(id),
					[
						{
							type: decision.append.type,
							data: decision.append.data,
							meta: { idempotencyKey: decision.append.key },
						},
					],
					{ expectedSeq: state.seq, actor: ctx.principal, tenant: deps.tenant },
				);
				return { ok: true, value: decision.value };
			} catch (error) {
				if (attempt === CAS_ATTEMPTS - 1) {
					return refuse(
						BUILD_REASON.conflict,
						`journal append for ${id} failed: ${error instanceof Error ? error.message : String(error)}`,
						"retry the command; it is idempotent",
						id,
					);
				}
			}
		}
		return refuse(
			BUILD_REASON.conflict,
			`journal append for ${id} did not settle`,
			"retry the command; it is idempotent",
			id,
		);
	}

	function unusable(state: BuildState, id: string): Refusal | undefined {
		if (!state.record)
			return refuse(
				BUILD_REASON.notFound,
				`no build ${id}`,
				"record the build first, or check the id",
				id,
			);
		if (state.unreadable) {
			return refuse(
				BUILD_REASON.journalUnreadable,
				`Build ${id} has an unreadable journal event`,
				"repair the journal from backup",
				id,
			);
		}
		if (state.yanked) {
			return refuse(
				BUILD_REASON.yanked,
				`Build ${id} was yanked: ${state.yanked.reason}`,
				"record and promote newer builds",
				id,
			);
		}
		if (state.retired) {
			return refuse(
				BUILD_REASON.retired,
				`Build ${id} was retired by retention`,
				"retirement is final: promote newer builds (a new declaration or artifacts)",
				id,
			);
		}
		return deps.signedReleases?.refuse(state.record);
	}

	async function govern(
		action: CdAction,
		subject: Readonly<Record<string, string>>,
		ctx: CdContext,
	): Promise<Outcome<string>> {
		if (!deps.authorizer) {
			return refuse(
				BUILD_REASON.ungoverned,
				`${action} needs a policy decision and the ledger has no authorizer`,
				"compose createBuildLedger with the CdAuthorizer (WP18 compose)",
				action,
			);
		}
		const decision = await deps.authorizer.authorize(action, subject, ctx);
		if (!decision.ok) {
			return refuseWith(
				reason(
					BUILD_REASON.unauthorized,
					`${action} was denied by policy`,
					"request the grant from a policy owner",
					action,
				),
				decision.reasons,
			);
		}
		if (decision.value.proposalOnly) {
			return refuse(
				BUILD_REASON.proposalOnly,
				`${principalName(ctx.principal)} may only propose ${action}`,
				"ask a granted principal to apply the proposal",
				action,
			);
		}
		return { ok: true, value: decision.value.decisionId };
	}

	async function catchUp(): Promise<void> {
		const options: JournalQuery = {
			tenant: deps.tenant,
			filter: { type: CD_EVENTS.BuildRecorded },
		};
		for await (const entry of readJournal(
			deps.store,
			indexedTo === undefined ? options : { ...options, after: indexedTo },
		)) {
			indexedTo = entry.position;
			const record = decode(BuildRecordSchema, entry.event.data);
			if (record && !index.has(record.buildId))
				index.set(record.buildId, record);
		}
	}

	async function deployments(): Promise<readonly CampDeployments[]> {
		const byCamp = new Map<string, string[]>();
		const histories: ReadonlyArray<readonly [string, string]> = [
			[CD_EVENTS.SetCreated, ""],
			[CD_EVENTS.PolicyBindingChanged, "#rail"],
		];
		for (const [type, suffix] of histories) {
			for await (const entry of readJournal(deps.store, {
				tenant: deps.tenant,
				filter: { type },
			})) {
				const buildId = referencedBuildId(entry.event.data);
				if (buildId === undefined)
					throw new RetentionAborted(`unreadable ${type} at ${entry.position}`);
				const streamCamp = entry.event.streamId.startsWith("cd-camp-")
					? entry.event.streamId.slice("cd-camp-".length)
					: "";
				const campId =
					stringField(entry.event.data, "campId", "camp_id") || streamCamp;
				if (campId === "")
					throw new RetentionAborted(
						`${type} at ${entry.position} names no Camp`,
					);
				if (buildId === "") continue;
				const key = `${campId}${suffix}`;
				const history = byCamp.get(key) ?? [];
				history.push(buildId);
				byCamp.set(key, history);
			}
		}
		return [...byCamp].map(([campId, buildIds]) => ({ campId, buildIds }));
	}

	async function inFlightPromotions(): Promise<readonly RetentionPin[]> {
		const requested = new Map<string, string>();
		for await (const entry of readJournal(deps.store, {
			tenant: deps.tenant,
			filter: { type: CD_EVENTS.EnvPromoteRequested },
		})) {
			const buildId = referencedBuildId(entry.event.data);
			if (buildId === undefined)
				throw new RetentionAborted(
					`unreadable ${CD_EVENTS.EnvPromoteRequested} at ${entry.position}`,
				);
			if (buildId !== "") requested.set(entry.event.streamId, buildId);
		}
		for (const type of TERMINAL_PROMOTION_EVENTS) {
			for await (const entry of readJournal(deps.store, {
				tenant: deps.tenant,
				filter: { type },
			})) {
				requested.delete(entry.event.streamId);
			}
		}
		return [...requested.values()].map((buildId) => ({
			buildId,
			reason: "in-flight-promotion" as const,
		}));
	}

	return {
		async record(input, ctx) {
			if (
				input.origin === BuildOrigin.UNSPECIFIED ||
				BuildOrigin[input.origin] === undefined
			) {
				return refused(
					refuse(
						BUILD_REASON.originInvalid,
						"Builds origin must be specified",
						"pass the ingress origin",
						"origin",
					),
					"record",
				);
			}
			const parsed = parseBuildManifest(input.manifest);
			if (!parsed.ok) return refused(parsed, "record");
			const { buildId, alias } = buildIdentity(parsed.value);
			const existing = await load(buildId);
			const untrusted = deps.signedReleases?.refuse(
				existing.record ?? { manifest: parsed.value, origin: input.origin },
			);
			if (untrusted) return refused(untrusted, "record");
			if (existing.record) return { ok: true, value: existing.record };
			const verified = await deps.artifacts.verify(parsed.value, ctx);
			if (!verified.ok) {
				return refused(
					refuseWith(
						reason(
							BUILD_REASON.artifactsUnverified,
							`artifact digests for ${parsed.value.bindle} could not be verified at their coordinates`,
							"publish the artifacts at the declared coordinates with the declared digests, then resubmit",
							buildId,
						),
						verified.reasons,
					),
					"record",
				);
			}
			const outcome = await mutate<BuildRecord>(buildId, ctx, async (state) => {
				if (state.record) return { ok: true, value: state.record };
				const record = create(BuildRecordSchema, {
					schemaVersion: BUILD_SCHEMA,
					buildId,
					alias,
					manifest: parsed.value,
					origin: input.origin,
					sourceName: input.sourceName ?? "",
					recordedBy: principalName(ctx.principal),
					recordedAt: iso(ctx.now()),
				});
				return {
					ok: true,
					value: record,
					append: {
						type: CD_EVENTS.BuildRecorded,
						data: body(BuildRecordSchema, record),
						key: CD_EVENTS.BuildRecorded,
					},
				};
			});
			if (outcome.ok) {
				index.set(buildId, outcome.value);
				emit(BUILD_METRIC.recorded, {
					origin: BuildOrigin[input.origin] ?? "",
					bindle: parsed.value.bindle,
				});
			}
			return outcome;
		},

		async yank(id, why, ctx) {
			const text = why.trim();
			if (text === "" || text.length > MAX_REASON) {
				return refused(
					refuse(
						BUILD_REASON.reasonRequired,
						"a yank needs a reason (1-1024 characters)",
						"state why the build is unsafe",
						id,
					),
					"yank",
				);
			}
			let appended = false;
			const outcome = await mutate<BuildRecord>(id, ctx, async (state) => {
				if (!state.record)
					return refuse(
						BUILD_REASON.notFound,
						`no build ${id}`,
						"check the id or alias",
						id,
					);
				if (state.yanked) return { ok: true, value: state.record };
				const decision = await govern(
					"build.yank",
					{ buildId: id, reason: text },
					ctx,
				);
				if (!decision.ok) return decision;
				const yanked = create(BuildYankedRecordSchema, {
					buildId: id,
					reason: text,
					yankedBy: principalName(ctx.principal),
					yankedAt: iso(ctx.now()),
				});
				appended = true;
				return {
					ok: true,
					value: state.record,
					append: {
						type: CD_EVENTS.BuildYanked,
						data: body(BuildYankedRecordSchema, yanked),
						key: CD_EVENTS.BuildYanked,
					},
				};
			});
			if (!outcome.ok) return refused(outcome, "yank");
			if (appended) emit(BUILD_METRIC.yanked);
			return outcome;
		},

		async bypass(input, ctx) {
			const text = input.reason.trim();
			if (String(input.campId).trim() === "") {
				return refused(
					refuse(
						BUILD_REASON.campRequired,
						"an approval names one Camp",
						"pass the target Camp id",
						"campId",
					),
					"bypass",
				);
			}
			if (text === "" || text.length > MAX_REASON) {
				return refused(
					refuse(
						BUILD_REASON.reasonRequired,
						"an approval needs a reason",
						"reference the incident or change",
						"reason",
					),
					"bypass",
				);
			}
			const nowMs = ctx.now();
			if (
				input.expiresAtMs <= nowMs ||
				input.expiresAtMs - nowMs > CD_DEFAULTS.hotfixApprovalMaxMs
			) {
				return refused(
					refuse(
						BUILD_REASON.approvalExpiry,
						`approval must expire after now and within ${CD_DEFAULTS.hotfixApprovalMaxMs} ms`,
						"choose an expiry within the hotfix maximum (72 h)",
						"expiresAtMs",
					),
					"bypass",
				);
			}
			const approvedBy = principalName(ctx.principal);
			const expiresAt = iso(input.expiresAtMs);
			let appended = false;
			const outcome = await mutate<BuildBypassedRecord>(
				input.buildId,
				ctx,
				async (state) => {
					const prior = state.bypasses.find(
						(item) =>
							item.campId === input.campId &&
							item.approvedBy === approvedBy &&
							item.reason === text &&
							item.expiresAt === expiresAt,
					);
					if (prior) return { ok: true, value: prior };
					const blocked = unusable(state, input.buildId);
					if (blocked) return blocked;
					const decision = await govern(
						"build.bypass",
						{
							buildId: input.buildId,
							campId: input.campId,
							reason: text,
							expiresAt,
						},
						ctx,
					);
					if (!decision.ok) return decision;
					const bypassed = create(BuildBypassedRecordSchema, {
						buildId: input.buildId,
						campId: input.campId,
						approvedBy,
						reason: text,
						decisionId: decision.value,
						approvedAt: iso(nowMs),
						expiresAt,
					});
					appended = true;
					return {
						ok: true,
						value: bypassed,
						append: {
							type: CD_EVENTS.BuildBypassed,
							data: body(BuildBypassedRecordSchema, bypassed),
							key: `${CD_EVENTS.BuildBypassed}:${decision.value}`,
						},
					};
				},
			);
			if (!outcome.ok) return refused(outcome, "bypass");
			if (appended) emit(BUILD_METRIC.bypassed);
			return outcome;
		},

		async qualify(input, ctx) {
			const result = input.result;
			if (result.verdict !== VerificationVerdict.PASS) {
				return refused(
					refuse(
						BUILD_REASON.verificationNotPass,
						`qualification needs a PASS verification; got ${VerificationVerdict[result.verdict] ?? result.verdict}`,
						"fix the release and verify again; FAIL and INCONCLUSIVE never qualify",
						result.verificationId,
					),
					"qualify",
				);
			}
			if (
				result.buildId !== input.buildId ||
				result.campId !== input.campId ||
				result.verificationId.trim() === ""
			) {
				return refused(
					refuse(
						BUILD_REASON.verificationMismatch,
						`verification ${result.verificationId} is for ${result.buildId} at ${result.campId}`,
						"qualify with the verification of this build at this Camp",
						result.verificationId,
					),
					"qualify",
				);
			}
			if (
				String(input.campId).trim() === "" ||
				input.pipeline.trim() === "" ||
				input.node.trim() === ""
			) {
				return refused(
					refuse(
						BUILD_REASON.campRequired,
						"qualification names a Camp, pipeline and node",
						"pass all three",
						"campId",
					),
					"qualify",
				);
			}
			const key = `${CD_EVENTS.BuildQualified}:${input.campId}:${input.pipeline}:${input.node}:${result.verificationId}`;
			let appended = false;
			const outcome = await mutate<BuildQualifiedRecord>(
				input.buildId,
				ctx,
				async (state) => {
					const prior = state.qualifications.find(
						(item) =>
							item.campId === input.campId &&
							item.pipeline === input.pipeline &&
							item.node === input.node &&
							item.verificationId === result.verificationId,
					);
					if (prior) return { ok: true, value: prior };
					const blocked = unusable(state, input.buildId);
					if (blocked) return blocked;
					const qualified = create(BuildQualifiedRecordSchema, {
						buildId: input.buildId,
						campId: input.campId,
						pipeline: input.pipeline,
						node: input.node,
						verificationId: result.verificationId,
						qualifiedAt: iso(ctx.now()),
					});
					appended = true;
					return {
						ok: true,
						value: qualified,
						append: {
							type: CD_EVENTS.BuildQualified,
							data: body(BuildQualifiedRecordSchema, qualified),
							key,
						},
					};
				},
			);
			if (!outcome.ok) return refused(outcome, "qualify");
			if (appended)
				emit(BUILD_METRIC.qualified, {
					pipeline: input.pipeline,
					node: input.node,
				});
			return outcome;
		},

		async get(id) {
			return (await load(id)).record;
		},

		async getByAlias(alias) {
			await catchUp();
			const matches = [...index.values()].filter(
				(record) => record.alias === alias,
			);
			return matches.length === 1 ? matches[0] : undefined;
		},

		async isUsable(id) {
			return unusable(await load(id), id) === undefined;
		},

		async qualifications(id) {
			return (await load(id)).qualifications;
		},

		async bypasses(id) {
			return (await load(id)).bypasses;
		},

		async list(query = {}) {
			await catchUp();
			const labels = Object.entries(query.labels ?? {});
			const matches = [...index.values()]
				.reverse()
				.filter(
					(record) =>
						query.bindle === undefined ||
						record.manifest?.bindle === query.bindle,
				)
				.filter((record) =>
					labels.every(
						([key, value]) => record.manifest?.labels[key] === value,
					),
				);
			return query.limit !== undefined && query.limit >= 0
				? matches.slice(0, query.limit)
				: matches;
		},

		async retire(policy: RetentionPolicyRecord, ctx) {
			await catchUp();
			const nowMs = ctx.now();
			const states = new Map<string, BuildState>();
			for (const id of index.keys()) states.set(id, await load(id));
			let camps: readonly CampDeployments[];
			let promotions: readonly RetentionPin[];
			try {
				camps = await deployments();
				promotions = await inFlightPromotions();
			} catch (error) {
				if (!(error instanceof RetentionAborted)) throw error;
				emit(BUILD_METRIC.retentionAborted, { reason: error.message });
				return [];
			}
			const candidates: RetentionCandidate[] = [];
			const bypasses: RetentionPin[] = [];
			for (const [id, state] of states) {
				if (!state.record || state.retired || state.unreadable) continue;
				candidates.push({
					buildId: id,
					bindle: state.record.manifest?.bindle ?? "",
					recordedAtMs: Date.parse(state.record.recordedAt),
					labels: state.record.manifest?.labels ?? {},
				});
				if (
					state.bypasses.some(
						(approval) => Date.parse(approval.expiresAt) > nowMs,
					)
				) {
					bypasses.push({ buildId: id, reason: "bypass" });
				}
			}
			const plan = planRetention({
				policy: {
					bindle: policy.bindle,
					keepPerCamp: policy.keepPerCamp,
					keepUnpromotedMs: Number(policy.keepUnpromotedMs),
					legalHoldLabels: policy.legalHoldLabels,
				},
				nowMs,
				candidates,
				deployments: camps,
				pinned: [...promotions, ...bypasses],
			});
			const retired: BuildRecord[] = [];
			for (const id of plan.retire) {
				const outcome = await mutate<BuildRecord | undefined>(
					id,
					ctx,
					async (state) => {
						if (!state.record || state.retired)
							return { ok: true, value: undefined };
						const record = create(BuildRetiredRecordSchema, {
							buildId: id,
							reason: `retention: unreferenced for ${Number(policy.keepUnpromotedMs) || CD_DEFAULTS.retentionKeepUnpromotedMs} ms`,
							retiredAt: iso(nowMs),
						});
						return {
							ok: true,
							value: state.record,
							append: {
								type: CD_EVENTS.BuildRetired,
								data: body(BuildRetiredRecordSchema, record),
								key: CD_EVENTS.BuildRetired,
							},
						};
					},
				);
				if (outcome.ok && outcome.value) retired.push(outcome.value);
			}
			if (retired.length > 0)
				emit(BUILD_METRIC.retired, { bindle: policy.bindle }, retired.length);
			return retired;
		},
	};
}
