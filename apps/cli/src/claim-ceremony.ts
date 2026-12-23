import {
	type ClaimBundle,
	ClaimError,
	type ClaimItem,
	outstandingObligations,
} from "@hobo/claims";
import type { VerbFlags } from "@hobo/cli-shell";
import type { CliContext, CommandResult, YardRuntime } from "@hobo/commands";
import { deploymentIdFor } from "@hobo/commands";
import { epochMs } from "@hobo/core/measure";
import {
	type ClaimActionOpener,
	openOwnedClaimAction,
	SecretStoreError,
} from "@hobo/identity-secret-store-claim";
import {
	AUTH_MD_PROVIDER_ID,
	authMdClaimActionOpener,
} from "@hobo/secrets-claim-adapters";
import { defaultHoboHome } from "./bare-metal-yard.js";
import {
	applyClaimCommand,
	type ClaimPlaneSnapshot,
	claimStatusView,
	expireDueTrial,
	isStaleClaimWrite,
	loadClaimState,
	rebuildClaimState,
	requireItem,
	trialIsClosed,
} from "./claim-plane.js";
import { isJsonString } from "./json.js";
import { LOCAL_TRIAL_ITEM, localTrialRef } from "./local-trial.js";
import {
	claimOwnerScope,
	createFileOneTimeActionStore,
} from "./one-time-action-store-file.js";
import { trialCleanupStatus } from "./trial-sweep.js";

// The ownership ceremony verbs.
//
//   hobo claim status                what is outstanding, per item, with clocks
//   hobo claim open <item>           redeem the one-time action for one item
//   hobo claim finalize <item>       verify ownership and discharge obligations
//
// These are separate from `hobo claim <account>`, which rebinds a HoBo
// deployment's owner. Provider ownership is a different state machine: the
// human can own the infrastructure while the agent is revoked, and both facts
// have to be representable.

export interface ClaimCeremonyInput {
	readonly subcommand: "status" | "open" | "finalize";
	readonly args: readonly string[];
	readonly flags: VerbFlags<"claim">;
	readonly context: CliContext;
	readonly deps: {
		readonly runtime?: YardRuntime;
		readonly env?: NodeJS.ProcessEnv;
		readonly now?: () => number;
		readonly bundle?: ClaimBundle;
		readonly verifyOwnership?: ClaimOwnershipVerifier;
		readonly fetchImpl?: typeof fetch;
		readonly claimActionOpeners?: Readonly<Record<string, ClaimActionOpener>>;
	};
}

function claimActionOpeners(
	deps: ClaimCeremonyInput["deps"],
): Readonly<Record<string, ClaimActionOpener>> {
	return (
		deps.claimActionOpeners ?? {
			[AUTH_MD_PROVIDER_ID]: authMdClaimActionOpener({
				fetchImpl: deps.fetchImpl ?? fetch,
			}),
		}
	);
}

export type ClaimOwnershipVerifier = (input: {
	readonly item: ClaimItem;
	readonly nowMs: number;
	// Where the item's one-time actions live, for a verifier that must redeem
	// HoBo's own revocation material (a secret store's bootstrap token).
	readonly deploymentRef?: string;
	readonly home?: string;
	readonly projectDir?: string;
}) => Promise<{
	readonly verified: boolean;
	readonly evidenceRef: string;
	readonly onlyBeforeEnd?: boolean;
}>;

function timeLeft(endsAt: number | null, nowMs: number): string {
	if (endsAt === null) return "";
	const minutes = Math.max(0, Math.ceil((endsAt - nowMs) / 60_000));
	const [days, hours] = [Math.floor(minutes / 1440), Math.floor(minutes / 60)];
	const left = days
		? `${days} d ${hours % 24} h`
		: hours
			? `${hours} h ${minutes % 60} min`
			: `${minutes} min`;
	return ` The trial ends in ${left}.`;
}

export function trialClosedRefusal(
	subcommand: "open" | "finalize" | "status" | "bind",
	{ state }: ClaimPlaneSnapshot,
	itemId?: string,
): CommandResult {
	const view = claimStatusView(state);
	return {
		ok: false,
		status: "expired",
		code: "CLAIM_EXPIRED",
		message: `hobo claim${subcommand === "bind" ? "" : ` ${subcommand}`}: ${itemId === undefined ? `the trial for "${state.deploymentRef}"` : `the claim on ${itemId}`} ended before ownership was verified.`,
		remediation: [
			"Run `hobo claim status` to see what is requested for cleanup. An ended trial cannot be reopened.",
		],
		data: {
			command: "claim",
			subcommand,
			deploymentRef: state.deploymentRef,
			...(itemId !== undefined ? { itemId } : undefined),
			leaseStatus: view.leaseStatus,
			cleanup: view.cleanup,
		},
	};
}

export function claimFailure<T>(
	subcommand: ClaimCeremonyInput["subcommand"] | "bind",
	error: T,
	itemId?: string,
): CommandResult {
	const verb = `hobo claim${subcommand === "bind" ? "" : ` ${subcommand}`}`;
	const data = {
		command: "claim",
		subcommand,
		...(itemId !== undefined ? { itemId } : undefined),
	};
	if (error instanceof ClaimError) {
		return {
			ok: false,
			status: "claim_failed",
			code: error.code,
			message: `${verb}: ${error.message}`,
			remediation: ["Run `hobo claim status` to see the current bundle state."],
			data,
		};
	}
	if (isStaleClaimWrite(error)) {
		return {
			ok: false,
			status: "conflict",
			code: "HOBO_CLAIM_CONFLICT",
			message: `${verb}: the claim changed while this command ran.`,
			remediation: [
				"Run `hobo claim status`, then retry if the item is still open.",
			],
			data,
		};
	}
	throw error;
}

export async function runClaimCeremony(
	input: ClaimCeremonyInput,
): Promise<CommandResult> {
	try {
		return await performClaimCeremony(input);
	} catch (error) {
		return claimFailure(input.subcommand, error, input.args[0]);
	}
}

const VERIFICATION_WRITE_ATTEMPTS = 3;

async function recordVerification(
	runtime: YardRuntime,
	snapshot: ClaimPlaneSnapshot,
	item: ClaimItem,
	verification: Awaited<ReturnType<ClaimOwnershipVerifier>>,
	now: () => number,
): Promise<ClaimPlaneSnapshot> {
	let current = await expireDueTrial(runtime, snapshot, now());
	for (let attempt = 1; ; attempt += 1) {
		const closed = finalizeIsClosed(current, item.id);
		if (
			closed &&
			(!verification.verified ||
				verification.onlyBeforeEnd === true ||
				requireItem(current.state, item.id).providerReportedClaim === true)
		)
			return current;
		try {
			const recorded = await applyClaimCommand(
				runtime,
				current,
				closed
					? {
							kind: "ObserveClaimItem",
							itemId: item.id,
							observedStatus: "claimed",
							at: now(),
						}
					: {
							kind: "VerifyOwnership",
							itemId: item.id,
							verified: verification.verified,
							evidenceRef: verification.evidenceRef,
							creatorAuthorityAfterClaim: item.creatorAuthorityAfterClaim,
						},
			);
			return {
				state: recorded.state,
				seq: recorded.seq,
				commandCount: current.commandCount + 1,
			};
		} catch (error) {
			if (attempt === VERIFICATION_WRITE_ATTEMPTS || !isStaleClaimWrite(error))
				throw error;
			current = await loadClaimState(
				runtime,
				current.state.deploymentRef,
				now(),
			);
			if (ownershipIsProven(requireItem(current.state, item.id)))
				return current;
		}
	}
}

function finalizeIsClosed(
	{ state }: ClaimPlaneSnapshot,
	itemId: string,
): boolean {
	return (
		state.lease?.status === "destroyed" ||
		requireItem(state, itemId).status === "expired"
	);
}

function ownershipIsProven({ evidenceRef, status }: ClaimItem): boolean {
	return (
		evidenceRef !== undefined &&
		(status === "verified" ||
			status === "needs-rotation" ||
			status === "completed")
	);
}

const unclaimedNotice = ({ cleanup }: ReturnType<typeof claimStatusView>) =>
	cleanup.length === 0
		? ""
		: ` The trial has ended, and ${cleanup.length} other resource(s) that nobody claimed are requested for cleanup.`;

async function performClaimCeremony(
	input: ClaimCeremonyInput,
): Promise<CommandResult> {
	const { runtime } = input.deps;
	if (runtime === undefined) {
		return {
			ok: false,
			status: "unavailable",
			code: "HOBO_NO_RUNTIME",
			message:
				"hobo claim has no Yard runtime wired — run it from the composed `hobo` binary.",
			data: { command: "claim", subcommand: input.subcommand },
		};
	}

	const env = input.deps.env ?? process.env;
	const now = input.deps.now ?? Date.now;
	const nowMs = now();
	const projectDir =
		input.context.projectDir ??
		(isJsonString(input.flags.cwd) ? input.flags.cwd : input.context.cwd);
	const trialRef = await localTrialRef(projectDir).catch(() => undefined);
	const hasLocalTrial =
		trialRef !== undefined &&
		(await rebuildClaimState(runtime, trialRef, `${trialRef}:0`)).commandCount >
			0;
	const usesTrial = hasLocalTrial && input.args[0] === LOCAL_TRIAL_ITEM;
	let deploymentRef = usesTrial ? trialRef : deploymentIdFor(projectDir);
	const home =
		isJsonString(input.flags.home) && input.flags.home.length > 0
			? input.flags.home
			: defaultHoboHome(env);

	let snapshot = await loadClaimState(runtime, deploymentRef, nowMs);
	const onlyTrial =
		hasLocalTrial && !usesTrial && input.subcommand === "status"
			? snapshot.commandCount === 0
			: false;
	if (onlyTrial && trialRef !== undefined) {
		deploymentRef = trialRef;
		snapshot = await loadClaimState(runtime, deploymentRef, nowMs);
	}
	const trialNotice =
		hasLocalTrial && deploymentRef !== trialRef
			? " This folder also has a local trial: run `hobo claim status trial`."
			: "";
	if (
		snapshot.state.bundle === undefined &&
		input.deps.bundle !== undefined &&
		!trialIsClosed(snapshot.state)
	) {
		const attached = await applyClaimCommand(runtime, snapshot, {
			kind: "AttachClaimBundle",
			bundle: input.deps.bundle,
		});
		snapshot = {
			...snapshot,
			state: attached.state,
			seq: attached.seq,
			commandCount: snapshot.commandCount + 1,
		};
	}

	if (snapshot.commandCount === 0) {
		return {
			ok: false,
			status: "no_claim_bundle",
			code: "HOBO_CLAIM_NO_BUNDLE",
			message: `hobo claim ${input.subcommand}: no claim bundle for "${deploymentRef}".`,
			remediation: [
				"Run `hobo offer <recipe-id>` and accept it, then deploy, to create a claim bundle.",
			],
			data: { command: "claim", subcommand: input.subcommand, deploymentRef },
		};
	}
	const itemId = input.args[0];
	if (itemId === undefined && input.subcommand !== "status") {
		return {
			ok: false,
			status: "usage",
			code: "HOBO_CLAIM_USAGE",
			message: `hobo claim ${input.subcommand} <item-id>`,
			remediation: ["Run `hobo claim status` to list item ids."],
			data: { command: "claim", subcommand: input.subcommand },
		};
	}
	if (
		snapshot.state.bundle === undefined &&
		!(trialIsClosed(snapshot.state) && input.subcommand === "status")
	) {
		if (trialIsClosed(snapshot.state))
			return trialClosedRefusal(input.subcommand, snapshot, itemId);
		return {
			ok: false,
			status: "repair_required",
			code: "HOBO_CLAIM_BUNDLE_MISSING",
			message: `hobo claim ${input.subcommand}: durable claim commands exist, but the claim bundle is missing.`,
			remediation: [
				"Recreate the claim bundle from the deployment offer before continuing.",
			],
			data: { command: "claim", subcommand: input.subcommand, deploymentRef },
		};
	}

	if (input.subcommand === "status") {
		const view = claimStatusView(snapshot.state);
		const outstanding = view.items.filter(
			(item) => item.status !== "completed",
		);
		if (view.access === "denied") {
			const cleanupStatus = await trialCleanupStatus(runtime, snapshot.state);
			const count = (outcome: (typeof cleanupStatus)[number]["outcome"]) =>
				cleanupStatus.filter((entry) => entry.outcome === outcome).length;
			const summary = [
				[count("removed"), "removed"],
				[count("pending"), "waiting"],
				[count("held"), "held"],
				[count("failed"), "failed"],
				[count("unsupported"), "to check at the provider"],
			]
				.filter(([total]) => total !== 0)
				.map(([total, label]) => `${total} ${label}`)
				.join(", ");
			return {
				ok: true,
				status: "expired",
				code: "HOBO_CLAIM_STATUS",
				message: `hobo claim status: the trial has ended and access is closed. Cleanup: ${summary || "nothing to remove"}.${trialNotice}`,
				data: {
					command: "claim",
					subcommand: "status",
					...view,
					cleanupStatus,
				},
			};
		}
		return {
			ok: true,
			status: outstanding.length === 0 ? "complete" : "outstanding",
			code: "HOBO_CLAIM_STATUS",
			message:
				outstanding.length === 0
					? `hobo claim status: every item in ${view.bundleId ?? "the bundle"} is complete.${unclaimedNotice(view)}${trialNotice}`
					: `hobo claim status: ${outstanding.length} of ${view.items.length} item(s) outstanding${
							view.earliestDeadline !== null
								? `, earliest deadline ${new Date(view.earliestDeadline).toISOString()}`
								: ""
						}.${timeLeft(view.trialEndsAt, nowMs)}${unclaimedNotice(view)}${trialNotice}`,
			data: { command: "claim", subcommand: "status", ...view },
		};
	}

	if (itemId === undefined)
		throw new ClaimError("CLAIM_REPAIR_REQUIRED", "claim item id missing");

	const item = requireItem(snapshot.state, itemId);

	if (input.subcommand === "open") {
		if (trialIsClosed(snapshot.state) && item.status !== "completed")
			return trialClosedRefusal("open", snapshot, itemId);
		if (item.oneTimeActionRef === undefined) {
			return {
				ok: false,
				status: "no_action",
				code: "HOBO_CLAIM_NO_ACTION",
				message: `hobo claim open: item ${itemId} has no pending one-time action.`,
				remediation:
					item.status === "completed"
						? ["This item is already complete."]
						: ["Run `hobo claim status` to see what this item is waiting on."],
				data: {
					command: "claim",
					subcommand: "open",
					itemId,
					status: item.status,
				},
			};
		}
		if (item.deadline !== undefined && item.deadline <= nowMs) {
			return {
				ok: false,
				status: "expired",
				code: "CLAIM_EXPIRED",
				message: `hobo claim open: the ownership action for ${itemId} expired at ${item.deadline}.`,
				remediation: [
					"Redeploy to obtain a fresh claim action, or accept expiry cleanup.",
				],
				data: { command: "claim", subcommand: "open", itemId },
			};
		}

		const store = createFileOneTimeActionStore({ home });
		const principal = store.owner(claimOwnerScope(deploymentRef, env, nowMs));
		const opener = claimActionOpeners(input.deps)[item.providerId];
		let presented: CommandResult["data"];
		if (opener === undefined) {
			const redeemed = await store.redeem({
				id: item.oneTimeActionRef,
				principal,
				audience: item.providerId,
				now: nowMs,
			});
			presented = { actionUrl: redeemed.value };
		} else {
			try {
				const action = await openOwnedClaimAction({
					store,
					principal,
					id: item.oneTimeActionRef,
					audience: item.providerId,
					nowMs: epochMs(nowMs),
					opener,
				});
				presented = {
					action: {
						verificationUri: action.verificationUri,
						userCode: action.userCode,
						expiresAt: action.expiresAtMs,
					},
				};
			} catch (error) {
				if (!(error instanceof SecretStoreError)) throw error;
				return {
					ok: false,
					status:
						error.code === "SECRET_STORE_CLAIM_EXPIRED"
							? "expired"
							: "claim_failed",
					code: error.code,
					message: `hobo claim open: ${error.message}.`,
					remediation: [
						`Run \`hobo claim open ${itemId}\` again for a new code.`,
					],
					data: { command: "claim", subcommand: "open", itemId },
				};
			}
		}

		// Observation only. A provider's redirect says a human went to the
		// page; it does not say ownership moved, and treating it as proof is
		// exactly the failure this state machine exists to prevent.
		const observed = await applyClaimCommand(runtime, snapshot, {
			kind: "ObserveClaimItem",
			itemId,
			observedStatus: "pending",
			at: nowMs,
		});

		return {
			ok: true,
			status: "opened",
			code: "HOBO_CLAIM_OPENED",
			message: `hobo claim open: complete the ${item.providerId} ownership step, then run \`hobo claim finalize ${itemId}\`.`,
			data: {
				command: "claim",
				subcommand: "open",
				itemId,
				providerId: item.providerId,
				// The bearer URL is returned to the caller once and never
				// persisted; the durable record holds only the action ref.
				...presented,
				deadline: item.deadline ?? null,
				lifecycle: observed.state.lifecycle,
			},
		};
	}

	if (finalizeIsClosed(snapshot, itemId))
		return trialClosedRefusal("finalize", snapshot, itemId);
	if (!ownershipIsProven(item)) {
		if (input.deps.verifyOwnership === undefined) {
			return {
				ok: false,
				status: "unavailable",
				code: "HOBO_CLAIM_VERIFIER_UNAVAILABLE",
				message: `hobo claim finalize: no independent provider verifier is configured for ${itemId}.`,
				remediation: [
					"Configure the provider ownership verifier, then retry finalize.",
				],
				data: { command: "claim", subcommand: "finalize", itemId },
			};
		}
		const verification = await input.deps.verifyOwnership({
			item,
			nowMs,
			deploymentRef,
			home,
			projectDir,
		});
		snapshot = await recordVerification(
			runtime,
			snapshot,
			item,
			verification,
			now,
		);
		if (finalizeIsClosed(snapshot, itemId))
			return trialClosedRefusal("finalize", snapshot, itemId);
	}

	const settled = requireItem(snapshot.state, itemId);
	const pending = outstandingObligations(settled);
	if (ownershipIsProven(settled) && pending.length > 0) {
		return {
			ok: false,
			status: "obligations_outstanding",
			code: "HOBO_CLAIM_OBLIGATIONS",
			message: `hobo claim finalize: ownership verified for ${itemId}, but ${pending.length} post-claim obligation(s) remain.`,
			remediation: pending.map(
				(action) => `Discharge ${action} before this item can complete.`,
			),
			data: {
				command: "claim",
				subcommand: "finalize",
				itemId,
				outstandingObligations: pending,
				lifecycle: snapshot.state.lifecycle,
			},
		};
	}

	const completed = await applyClaimCommand(runtime, snapshot, {
		kind: "CompleteClaimItem",
		itemId,
		at: now(),
	});
	const view = claimStatusView(completed.state);
	return {
		ok: true,
		status: "finalized",
		code: "HOBO_CLAIM_FINALIZED",
		message: `hobo claim finalize: ${itemId} is owned and verified (${view.items.filter((entry) => entry.status !== "completed").length} item(s) still outstanding).`,
		data: { command: "claim", subcommand: "finalize", itemId, ...view },
	};
}
