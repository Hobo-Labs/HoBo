import type { CommandModule, YardRuntime } from "@hobo/commands";
import { deploymentIdFor } from "@hobo/commands";
import {
	currentFenceToken,
	deploymentViewProjection,
	foldErasedSubjects,
	subjectErasureRequested,
} from "@hobo/control-plane";
import type { PrincipalRef } from "@hobo-labs/core";
import {
	hasLocalDeploymentEvents,
	localScope,
	visibleDeployment,
	withLocalStore,
} from "./project-ownership.js";

export interface EraseCommandDeps {
	// The shared Yard runtime whose durable log records the erasure request.
	readonly runtime?: YardRuntime;
}

const ERASE_ACTOR: PrincipalRef = { kind: "system", id: "yard/erasure" };

// `hobo erase <subject>` — request crypto-shred erasure for a data subject
// (HOBO-295). It appends a `subject.ErasureRequested` fact to the authoritative
// log — historical events are NEVER rewritten — after which projections redact
// the subject on rebuild (e.g. `hobo attest` masks the subject's identifier).
// The append-only request is the auditable record; field-level key-shred of
// encrypted PII is the downstream crypto-shred processor. Reads/writes only the
// local event store; no cloud call, no credential.
async function requestErasure(
	store: YardRuntime["store"],
	projectDir: string,
	deploymentId: string,
	subject: string,
	scopeOf?: typeof localScope,
): Promise<"absent" | "already-erased" | "requested"> {
	const { events } = await visibleDeployment(
		store,
		projectDir,
		deploymentId,
		scopeOf,
	);
	const latest = events.at(-1);
	if (!latest) return "absent";
	if (foldErasedSubjects(events).has(subject)) return "already-erased";
	const stream = `deployment:${deploymentId}`;
	const fenceToken = currentFenceToken(store, stream);
	await store.append(
		stream,
		[
			subjectErasureRequested({
				subject,
				reason: "operator-requested erasure",
			}),
		],
		{
			expectedSeq: latest.seq,
			actor: ERASE_ACTOR,
			tenant: latest.tenant,
			...(fenceToken !== undefined && { fenceToken }),
		},
	);
	return "requested";
}

export function createEraseCommand(
	deps: EraseCommandDeps = {},
): CommandModule<"erase"> {
	return {
		run: async ({ context, flags, args, emitProgress }) => {
			const { runtime } = deps;
			if (!runtime) {
				return {
					ok: false,
					status: "unavailable",
					code: "HOBO_NO_RUNTIME",
					message:
						"hobo erase has no Yard runtime wired — run it from the composed `hobo` binary.",
					data: { command: "erase" },
				};
			}

			const subject = args[0] ?? flags.target;
			if (!subject) {
				return {
					ok: false,
					status: "usage",
					code: "HOBO_ERASE_NO_SUBJECT",
					message:
						"hobo erase needs a data subject: `hobo erase <subject>` (or `--target <subject>`).",
					remediation: ["Pass the subject id to crypto-shred."],
					data: { command: "erase" },
				};
			}

			const projectDir = context.projectDir ?? flags.cwd ?? context.cwd;
			const deploymentId = deploymentIdFor(projectDir);
			const _stream = `deployment:${deploymentId}`;

			const yard = await requestErasure(
				runtime.store,
				projectDir,
				deploymentId,
				subject,
			);
			const local = hasLocalDeploymentEvents(projectDir)
				? await withLocalStore(projectDir, (store, id) =>
						requestErasure(store, projectDir, id, subject, localScope),
					)
				: "absent";
			if (yard === "absent" && local === "absent")
				return {
					ok: false,
					status: "no_deployment",
					code: "HOBO_ERASE_NO_DEPLOYMENT",
					message: `hobo erase: no deployment found for "${deploymentId}" — run \`hobo up\` first.`,
					data: { command: "erase", deploymentId },
				};
			if (yard !== "requested" && local !== "requested")
				return {
					ok: true,
					status: "already_erased",
					code: "HOBO_OK",
					message: `hobo erase: subject "${subject}" is already crypto-shred erased.`,
					data: { command: "erase", deploymentId, subject },
				};
			emitProgress(`erasure requested: ${subject}`);

			// The DeploymentView still holds the deployment; nothing is rewritten.
			const view = deploymentViewProjection.get(
				deploymentViewProjection.fold(
					(await visibleDeployment(runtime.store, projectDir)).events,
				),
				deploymentId,
			);

			return {
				ok: true,
				status: "erasure_requested",
				code: "HOBO_OK",
				message: `hobo erase: crypto-shred erasure requested for "${subject}" — projections will redact it on rebuild (no history rewritten).`,
				data: {
					command: "erase",
					deploymentId,
					subject,
					// Proof the append did not rewrite history: the deployment is intact.
					deploymentStatus: view?.status ?? "unknown",
					historyPreserved: true,
				},
			};
		},
	};
}
