import { createHash } from "node:crypto";
import type { IacDiff, IacExecutionProvider, JsonObject } from "@hobo/core";
import { isJsonString } from "@hobo/core/json";
import type { ResourcePlan } from "../plan-types.js";
import { isAmbientCredentialKey } from "./ambient-credential.js";

// domain-view:
export interface IacProgram {
	programId: string;
	deploymentId: string;
	resourceId: string;
	provider: string;
	driver: string;
	action: "preview" | "apply" | "destroy";
	stackName: string;
	operationGeneration?: string;
	resource?: ResourcePlan;
}

export type IacOutputs = Record<string, string>;

// domain-view:
export interface ScopedCredential {
	id: string;
	scope: string;
	ttlSeconds: number;
	readonly ambient: false;
}

export type { IacDiff, IacDriftReport } from "@hobo/core";
export type IacProvider = IacExecutionProvider<IacProgram>;

export type ExecEventType =
	| "exec.Started"
	| "exec.Output"
	| "exec.Diff"
	| "exec.Succeeded"
	| "exec.Failed";

export interface ExecEvent {
	type: ExecEventType;
	execId: string;
	seq: number;
	data: JsonObject;
}

export interface ExecSandboxContext {
	execId: string;
	backend: "firecracker" | "container" | "in-process";
	readonly ambientCredentials?: boolean;
	credentialId: string;
	allowedEgress: string[];
}

export interface ExecResultSucceeded {
	status: "succeeded";
	execId: string;
	events: ExecEvent[];
	outputs: IacOutputs;
	diff: IacDiff;
	sandbox: ExecSandboxContext;
}

interface ExecResultFailureBase {
	status: "failed";
	execId: string;
	events: ExecEvent[];
	reason: string;
	sandbox: ExecSandboxContext;
}

export type ExecResultFailed = ExecResultFailureBase &
	(
		| {
				classification: "retryable" | "fatal";
				requiresReconciliation?: false;
				reservationId?: never;
				reconciliationOperation?: never;
		  }
		| {
				classification: "fatal";
				requiresReconciliation: true;
				reservationId?: string;
				reconciliationOperation: IacProgram["action"];
		  }
	);

export type ExecResult = ExecResultSucceeded | ExecResultFailed;

interface ReconciliationMetadata {
	requiresReconciliation: true;
	reconciliationOperation: IacProgram["action"];
	reservationId?: string;
}

interface ProviderFailure {
	reason: string;
	requiresReconciliation: boolean;
	provesNotStarted: boolean;
	reservationId?: string;
}

export interface ExecRunOptions {
	ambientEnv?: Record<string, string>;
	egressAttempts?: Array<{ target: string; channel?: "normal" | "covert" }>;
}

export interface Executor {
	readonly driver?: string;
	run(
		program: IacProgram,
		credential: ScopedCredential,
		options?: ExecRunOptions,
	): Promise<ExecResult>;
}

export { isAmbientCredentialKey } from "./ambient-credential.js";

export interface InProcessExecutorOptions {
	iac: IacProvider;
	allowedEgress?: string[];
	now?: () => string;
}

type HashRefInput = IacProgram | Readonly<Record<string, string>>;

function hashRef(value: HashRefInput): string {
	return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}

export function iacExecutionId(program: IacProgram): string {
	const digest =
		program.operationGeneration === undefined
			? hashRef({ programId: program.programId, action: program.action })
			: hashRef({
					programId: program.programId,
					action: program.action,
					operationGeneration: program.operationGeneration,
				});
	return `exec-${program.action}-${program.operationGeneration === undefined ? digest.slice(7, 19) : digest.slice(7)}`;
}

export function createInProcessExecutor(
	options: InProcessExecutorOptions,
): Executor {
	const iac = options.iac;
	const allowedEgress = [...(options.allowedEgress ?? [])];
	const allowed = new Set(allowedEgress);

	return {
		driver: iac.id,
		async run(program, credential, runOptions = {}) {
			const execId = iacExecutionId(program);
			const events: ExecEvent[] = [];
			let seq = 0;
			const push = (type: ExecEventType, data: JsonObject): void => {
				seq += 1;
				events.push({ type, execId, seq, data });
			};

			const { ambientEnv } = runOptions;
			const leaked = Object.entries(ambientEnv ?? {})
				.filter(
					([key, value]) =>
						isAmbientCredentialKey(key) &&
						isJsonString(value) &&
						value.length > 0,
				)
				.map(([key]) => key);
			const ambientCredentials =
				ambientEnv === undefined ? undefined : leaked.length > 0;
			const sandbox: ExecSandboxContext = {
				execId,
				backend: "in-process",
				...(ambientCredentials !== undefined && { ambientCredentials }),
				credentialId: credential.id,
				allowedEgress: [...allowedEgress],
			};

			push("exec.Started", {
				resourceId: program.resourceId,
				programHash: hashRef(program),
			});

			if (credential.ambient !== false) {
				return fail(
					events,
					push,
					sandbox,
					"fatal",
					"sandbox.ambient_credentials: injected credential is not scoped",
				);
			}
			if (leaked.length > 0) {
				return fail(
					events,
					push,
					sandbox,
					"fatal",
					`sandbox.ambient_credentials: ambient cloud credentials present (${leaked.sort().join(", ")}); creds must arrive only via the scoped token`,
				);
			}

			push("exec.Output", {
				stream: "stdout",
				line: `sandbox=in-process driver=${program.driver} action=${program.action} ambientCredentials=${ambientCredentials ?? "unchecked"} scope=${credential.scope}`,
			});

			for (const attempt of runOptions.egressAttempts ?? []) {
				if (!allowed.has(attempt.target)) {
					push("exec.Output", {
						stream: "stderr",
						line: `egress denied: ${attempt.target}`,
					});
					return fail(
						events,
						push,
						sandbox,
						"fatal",
						`sandbox.egress_scope: undeclared egress denied: ${attempt.target}`,
					);
				}
			}

			let mutationStarted = false;
			try {
				const diff = await iac.preview(program);
				push("exec.Diff", { summary: diff.summary, changes: diff.changes });
				if (program.action === "preview") {
					push("exec.Succeeded", { outputsHash: hashRef({}) });
					return {
						status: "succeeded",
						execId,
						events,
						outputs: {},
						diff,
						sandbox,
					};
				}

				if (program.action === "destroy") {
					mutationStarted = true;
					await iac.destroy(program);
					push("exec.Succeeded", {
						outputsHash: hashRef({ destroyed: program.resourceId }),
					});
					return {
						status: "succeeded",
						execId,
						events,
						outputs: {},
						diff,
						sandbox,
					};
				}

				mutationStarted = true;
				const outputs = await iac.apply(program);
				push("exec.Succeeded", { outputsHash: hashRef(outputs) });
				return { status: "succeeded", execId, events, outputs, diff, sandbox };
			} catch (error) {
				const failure = readProviderFailure(error);
				const uncertain =
					failure.requiresReconciliation ||
					failure.reservationId !== undefined ||
					(mutationStarted && !failure.provesNotStarted);
				const reconciliation: ReconciliationMetadata = {
					requiresReconciliation: true,
					reconciliationOperation: program.action,
				};
				if (failure.reservationId !== undefined)
					reconciliation.reservationId = failure.reservationId;
				return fail(
					events,
					push,
					sandbox,
					uncertain ? "fatal" : "retryable",
					`executor.apply_failed: ${failure.reason}`,
					uncertain ? reconciliation : undefined,
				);
			}
		},
	};
}

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters */
function readProviderFailure(error: unknown): ProviderFailure {
	try {
		const reason = (
			error instanceof Error ? error.message : String(error)
		).slice(0, 4096);
		const requiresReconciliation =
			typeof error === "object" &&
			error !== null &&
			"requiresReconciliation" in error &&
			error.requiresReconciliation === true;
		const provesNotStarted =
			typeof error === "object" &&
			error !== null &&
			Object.getOwnPropertyDescriptor(error, "requiresReconciliation")
				?.value === false &&
			Object.getOwnPropertyDescriptor(error, "executionOutcome")?.value ===
				"not-started";
		const candidateId =
			typeof error === "object" && error !== null && "reservationId" in error
				? error.reservationId
				: undefined;
		if (
			typeof candidateId === "string" &&
			candidateId.length > 0 &&
			candidateId.length <= 204 &&
			candidateId.trim() === candidateId &&
			!/[\p{Cc}]/u.test(candidateId)
		) {
			return {
				reason,
				requiresReconciliation,
				provesNotStarted,
				reservationId: candidateId,
			};
		}
		return { reason, requiresReconciliation, provesNotStarted };
	} catch {
		return {
			reason: "uninspectable provider failure",
			requiresReconciliation: true,
			provesNotStarted: false,
		};
	}
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters */

function fail(
	events: ExecEvent[],
	push: (type: ExecEventType, data: JsonObject) => void,
	sandbox: ExecSandboxContext,
	classification: "retryable" | "fatal",
	reason: string,
	reconciliation?: ReconciliationMetadata,
): ExecResultFailed {
	if (reconciliation !== undefined) {
		push("exec.Failed", { classification: "fatal", reason, ...reconciliation });
		return {
			status: "failed",
			execId: sandbox.execId,
			events,
			classification: "fatal",
			reason,
			...reconciliation,
			sandbox,
		};
	}
	push("exec.Failed", { classification, reason });
	return {
		status: "failed",
		execId: sandbox.execId,
		events,
		classification,
		reason,
		sandbox,
	};
}

export interface CredentialBroker {
	issue(request: { scope: string; ttlSeconds?: number }): ScopedCredential;
	revoke(credential: ScopedCredential): void;
	activeCount(): number;
}

export function credentialScope(input: {
	tenant: string;
	resourceId: string;
	driver: string;
	action: string;
}): string {
	return `tenant:${input.tenant}/resource:${input.resourceId}/job:${input.driver}/action:${input.action}`;
}

export function createInProcessCredentialBroker(): CredentialBroker {
	const active = new Map<string, ScopedCredential>();
	return {
		issue({ scope, ttlSeconds = 300 }) {
			if (!scope) throw new TypeError("credential scope is required");
			const id = `scoped-${createHash("sha256").update(scope).digest("hex").slice(0, 12)}`;
			const credential: ScopedCredential = {
				id,
				scope,
				ttlSeconds,
				ambient: false,
			};
			active.set(id, credential);
			return credential;
		},
		revoke(credential) {
			if (credential?.id) active.delete(credential.id);
		},
		activeCount() {
			return active.size;
		},
	};
}
