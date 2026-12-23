import { compareInstants, instant } from "@hobo/core/order";
import {
	assertNoSecrets,
	type ClaimCommand,
	type ClaimEvent,
	claimAtomicityOf,
	outstandingObligations,
} from "./events.js";
import {
	type ClaimBundle,
	type ClaimBundleStatus,
	ClaimError,
	type ClaimItem,
	type ClaimItemStatus,
	type GuestDeploymentState,
	type GuestLease,
	type GuestLeaseCleanupRequest,
	type Instant,
} from "./types.js";

export type ClaimCoordinatorState = {
	readonly deploymentRef: string;
	readonly lifecycle: GuestDeploymentState;
	readonly offerId?: string;
	readonly offerDigest?: string;
	readonly acceptedAt?: Instant;
	readonly lease?: GuestLease;
	readonly bundle?: ClaimBundle;
	readonly fencingToken: string;
	readonly appliedIdempotencyKeys: readonly string[];
	readonly provisionedSubjects: readonly string[];
	readonly agentAuthorized: boolean;
};

export type ReduceResult = {
	readonly state: ClaimCoordinatorState;
	readonly events: readonly ClaimEvent[];
};

export function initialState(
	deploymentRef: string,
	fencingToken: string,
): ClaimCoordinatorState {
	return {
		deploymentRef,
		lifecycle: "Offered",
		fencingToken,
		appliedIdempotencyKeys: [],
		provisionedSubjects: [],
		agentAuthorized: false,
	};
}

function replaceItem(
	bundle: ClaimBundle,
	itemId: string,
	update: (item: ClaimItem) => ClaimItem,
): ClaimBundle {
	let found = false;
	const items = bundle.items.map((item) => {
		if (item.id !== itemId) return item;
		found = true;
		return update(item);
	});
	if (!found) {
		throw new ClaimError(
			"CLAIM_REPAIR_REQUIRED",
			`unknown claim item ${itemId}`,
		);
	}
	return { ...bundle, items };
}

function deriveEarliestDeadline(
	items: readonly ClaimItem[],
): Instant | undefined {
	const deadlines: Instant[] = [];
	for (const item of items) {
		if (item.status === "completed" || item.deadline === undefined) {
			continue;
		}
		deadlines.push(item.deadline);
	}
	return deadlines.length === 0 ? undefined : Math.min(...deadlines);
}

function deriveBundleStatus(bundle: ClaimBundle): ClaimBundleStatus {
	const statuses = bundle.items.map((item) => item.status);
	if (statuses.every((status) => status === "completed")) return "complete";
	if (statuses.some((status) => status === "compensating"))
		return "compensating";
	if (statuses.some((status) => status === "failed")) return "failed";
	if (statuses.some((status) => status === "repairable-failure")) {
		return "claimed-needs-remediation";
	}
	if (statuses.some((status) => status === "expired")) {
		return bundle.items.some(ownerHolds) ? "partially-claimed" : "expired";
	}
	if (statuses.some((status) => status === "completed"))
		return "partially-claimed";
	if (statuses.some((status) => status !== "pending")) return "in-progress";
	return "pending";
}

const SETTLED_LIFECYCLES: ReadonlySet<GuestDeploymentState> = new Set([
	"Expired",
	"Destroyed",
	"Compensating",
]);

const PROVISIONING_LIFECYCLES: ReadonlySet<GuestDeploymentState> = new Set([
	"Accepted",
	"Provisioning",
	"UnclaimedActive",
]);

const FINISHED_ITEM_STATUSES: ReadonlySet<ClaimItemStatus> = new Set([
	"completed",
	"expired",
	"compensating",
	"failed",
]);

function deriveLifecycle(
	previous: GuestDeploymentState,
	bundle: ClaimBundle | undefined,
	agentAuthorized: boolean,
): GuestDeploymentState {
	if (bundle === undefined) return previous;
	if (
		previous === "Expired" ||
		previous === "Destroyed" ||
		previous === "Compensating"
	) {
		return previous;
	}
	const status = bundle.status;
	if (status === "complete") {
		return agentAuthorized ? "OwnerAndAgentControlled" : "OwnerControlled";
	}
	if (
		status === "claimed-needs-remediation" ||
		status === "partially-claimed"
	) {
		return "RepairableFailure";
	}
	if (status === "compensating") return "Compensating";
	if (status === "expired") return "Expired";
	if (status === "in-progress") {
		const anyVerified = bundle.items.some(
			(item) => item.status === "verified" || item.status === "needs-rotation",
		);
		if (anyVerified) {
			return bundle.items.some((item) => item.status === "needs-rotation")
				? "ClaimedNeedsRotation"
				: "ClaimedNeedsVerification";
		}
		return "ClaimPending";
	}
	return previous;
}

function refreshBundle(
	state: ClaimCoordinatorState,
	bundle: ClaimBundle,
): ClaimCoordinatorState {
	const withDeadline: ClaimBundle = {
		...bundle,
		atomicity: claimAtomicityOf(bundle.items),
		status: deriveBundleStatus(bundle),
	};
	const earliest = deriveEarliestDeadline(withDeadline.items);
	const finalBundle: ClaimBundle =
		earliest === undefined
			? (() => {
					const { earliestDeadline: _dropped, ...rest } = withDeadline;
					return rest as ClaimBundle;
				})()
			: { ...withDeadline, earliestDeadline: earliest };
	return {
		...state,
		bundle: finalBundle,
		lifecycle: deriveLifecycle(
			state.lifecycle,
			finalBundle,
			state.agentAuthorized,
		),
	};
}

export function leaseDeadline(lease: GuestLease): Instant | undefined {
	const { claimBy, expiresAt } = lease;
	if (claimBy === undefined) return expiresAt;
	if (expiresAt === undefined) return claimBy;
	return Math.min(claimBy, expiresAt);
}

export function leaseIsDue(lease: GuestLease, at: Instant): boolean {
	const deadline = leaseDeadline(lease);
	if (deadline === undefined) return false;
	return compareInstants(instant(deadline), instant(at)) <= 0;
}

function leaseHasEnded({ status }: GuestLease): boolean {
	return status === "expired" || status === "destroyed";
}

function ownerHolds(item: ClaimItem): boolean {
	return item.evidenceRef !== undefined;
}

function everyItemMayBeOwned(bundle: ClaimBundle | undefined): boolean {
	return (
		bundle !== undefined &&
		bundle.items.length > 0 &&
		bundle.items.every((item) => ownerHolds(item) || awaitsVerification(item))
	);
}

function awaitsVerification(item: ClaimItem): boolean {
	return item.status === "observed";
}

function everyClaimEnded(bundle: ClaimBundle | undefined): boolean {
	if (bundle === undefined) return false;
	return (
		bundle.items.some((item) => item.status === "expired") &&
		bundle.items.every((item) => item.status === "expired" || ownerHolds(item))
	);
}

function expireOpenItems(bundle: ClaimBundle): ClaimBundle {
	return {
		...bundle,
		items: bundle.items.map((item) =>
			ownerHolds(item) ||
			awaitsVerification(item) ||
			FINISHED_ITEM_STATUSES.has(item.status)
				? item
				: { ...item, status: "expired" satisfies ClaimItemStatus },
		),
	};
}

function unownedSubjects(state: ClaimCoordinatorState): readonly string[] {
	const kept = new Set(
		(state.bundle?.items ?? [])
			.filter((item) => ownerHolds(item) || awaitsVerification(item))
			.map((item) => item.subjectRef),
	);
	return [...new Set(state.provisionedSubjects)].filter(
		(subjectRef) => !kept.has(subjectRef),
	);
}

export function cleanupRequests(
	state: ClaimCoordinatorState,
): readonly GuestLeaseCleanupRequest[] {
	const { lease } = state;
	if (lease === undefined || !leaseHasEnded(lease)) return [];
	const dueAt =
		lease.cleanupPolicy === "retain-until-provider-expiry"
			? lease.expiresAt
			: leaseDeadline(lease);
	return unownedSubjects(state).map((subjectRef) => ({
		leaseId: lease.id,
		subjectRef,
		cleanupPolicy: lease.cleanupPolicy,
		...(dueAt !== undefined ? { dueAt } : undefined),
	}));
}

function emitNewCleanupRequests(
	events: ClaimEvent[],
	before: ClaimCoordinatorState,
	after: ClaimCoordinatorState,
): void {
	const requested = new Set(
		cleanupRequests(before).map((request) => request.subjectRef),
	);
	for (const request of cleanupRequests(after)) {
		if (requested.has(request.subjectRef)) continue;
		emit(events, { type: "GuestLeaseCleanupRequested", ...request });
	}
}

const ACCEPTED_LEASE_TERMS = [
	"schemaVersion",
	"subjectRef",
	"bootstrapStrategyRef",
	"bootstrapClass",
	"createdAt",
	"renewable",
	"maximumRenewals",
	"quotaRef",
	"costCapRef",
	"cleanupPolicy",
	"fencingToken",
] as const satisfies readonly (keyof GuestLease)[];

const OBSERVED_LEASE_FIELDS = [
	"expiresAt",
	"claimBy",
	"status",
	"observedProviderVersion",
] as const satisfies readonly (keyof GuestLease)[];

function earlier(
	held: Instant | undefined,
	offered: Instant | undefined,
): Instant | undefined {
	if (held === undefined) return offered;
	if (offered === undefined) return held;
	return Math.min(held, offered);
}

function renewalIsAccepted(held: GuestLease, offered: GuestLease): boolean {
	return (
		held.renewable &&
		offered.renewalCount === held.renewalCount + 1 &&
		(held.maximumRenewals === undefined ||
			offered.renewalCount <= held.maximumRenewals) &&
		(leaseDeadline(held) === undefined || leaseDeadline(offered) !== undefined)
	);
}

function observeLease(held: GuestLease, offered: GuestLease): GuestLease {
	const expiresAt = earlier(held.expiresAt, offered.expiresAt);
	const claimBy = earlier(held.claimBy, offered.claimBy);
	const observedProviderVersion =
		offered.observedProviderVersion ?? held.observedProviderVersion;
	return {
		...held,
		...(expiresAt !== undefined ? { expiresAt } : undefined),
		...(claimBy !== undefined ? { claimBy } : undefined),
		...(observedProviderVersion !== undefined
			? { observedProviderVersion }
			: undefined),
		status: leaseHasEnded(offered) ? held.status : offered.status,
	};
}

function reserveLease(
	held: GuestLease | undefined,
	offered: GuestLease,
): GuestLease {
	if (held === undefined) return offered;
	if (held.id !== offered.id) {
		throw new ClaimError(
			"PROVISIONING_CONFLICT",
			`lease ${held.id} already holds this deployment; refusing to reserve ${offered.id}`,
		);
	}
	if (leaseHasEnded(held) || offered.renewalCount < held.renewalCount)
		return held;
	const renews = offered.renewalCount > held.renewalCount;
	if (
		ACCEPTED_LEASE_TERMS.some((term) => held[term] !== offered[term]) ||
		(renews && !renewalIsAccepted(held, offered))
	) {
		throw new ClaimError(
			"CONSENT_REQUIRED",
			`lease ${held.id} cannot change or renew beyond its accepted terms`,
		);
	}
	if (renews) return offered;
	const observed = observeLease(held, offered);
	return OBSERVED_LEASE_FIELDS.some((field) => held[field] !== observed[field])
		? observed
		: held;
}

function emit(events: ClaimEvent[], event: ClaimEvent): void {
	assertNoSecrets(event);
	events.push(event);
}

export type ReduceOptions = {
	readonly fencingToken: string;
};

export function reduce(
	state: ClaimCoordinatorState,
	command: ClaimCommand,
	options: ReduceOptions,
): ReduceResult {
	if (options.fencingToken !== state.fencingToken) {
		throw new ClaimError(
			"STALE_FENCE",
			"fencing token does not match the active lease holder; refusing to mutate",
		);
	}

	const events: ClaimEvent[] = [];
	let next = state;

	switch (command.kind) {
		case "CompileDeploymentOffer": {
			if (state.lifecycle !== "Offered") break;
			next = { ...state, offerId: command.offerId, lifecycle: "Offered" };
			emit(events, {
				type: "DeploymentOfferCompiled",
				offerId: command.offerId,
				offerDigest: "",
			});
			break;
		}
		case "AcceptDeploymentOffer": {
			if (state.lifecycle !== "Offered") {
				break;
			}
			next = {
				...state,
				lifecycle: "Accepted",
				offerDigest: command.offerDigest,
				acceptedAt: command.acceptedAt,
			};
			emit(events, {
				type: "DeploymentOfferAccepted",
				offerId: command.offerId,
				offerDigest: command.offerDigest,
				at: command.acceptedAt,
			});
			break;
		}
		case "ReserveGuestLease": {
			if (SETTLED_LIFECYCLES.has(state.lifecycle)) break;
			const lease = reserveLease(state.lease, command.lease);
			if (lease === state.lease) break;
			next = { ...state, lease };
			emit(events, {
				type: "GuestLeaseReserved",
				leaseId: lease.id,
				...(lease.expiresAt !== undefined
					? { expiresAt: lease.expiresAt }
					: undefined),
				...(lease.claimBy !== undefined
					? { claimBy: lease.claimBy }
					: undefined),
			});
			break;
		}
		case "StartGuestDeployment": {
			if (state.appliedIdempotencyKeys.includes(command.idempotencyKey)) break;
			if (state.lifecycle !== "Accepted") {
				throw new ClaimError(
					"PROVISIONING_CONFLICT",
					`cannot start a guest deployment from lifecycle ${state.lifecycle}; the offer must be accepted first`,
				);
			}
			next = {
				...state,
				lifecycle: "Provisioning",
				appliedIdempotencyKeys: [
					...state.appliedIdempotencyKeys,
					command.idempotencyKey,
				],
			};
			emit(events, {
				type: "GuestDeploymentStarted",
				deploymentRef: command.deploymentRef,
			});
			break;
		}
		case "RecordProvisionedSubject": {
			if (state.appliedIdempotencyKeys.includes(command.idempotencyKey)) break;
			next = {
				...state,
				lifecycle: PROVISIONING_LIFECYCLES.has(state.lifecycle)
					? "UnclaimedActive"
					: state.lifecycle,
				appliedIdempotencyKeys: [
					...state.appliedIdempotencyKeys,
					command.idempotencyKey,
				],
				provisionedSubjects: [...state.provisionedSubjects, command.subjectRef],
			};
			emit(events, {
				type: "ProviderSubjectProvisioned",
				subjectRef: command.subjectRef,
				subjectKind: command.subjectKind,
				providerId: command.providerId,
			});
			break;
		}
		case "AttachClaimBundle": {
			if (state.bundle !== undefined) break;
			if (state.lease?.status === "expired") {
				throw new ClaimError(
					"LEASE_EXPIRED",
					`lease ${state.lease.id} expired before its claim bundle was attached`,
				);
			}
			next = attachBundle(state, command.bundle);
			break;
		}
		case "RecordClaimAction": {
			const bundle = requireBundle(state);
			const updated = replaceItem(bundle, command.itemId, (item) => ({
				...item,
				oneTimeActionRef: command.oneTimeActionRef,
				...(command.deadline !== undefined
					? { deadline: command.deadline }
					: undefined),
			}));
			next = refreshBundle(state, updated);
			emit(events, {
				type: "ClaimActionSecured",
				itemId: command.itemId,
				oneTimeActionRef: command.oneTimeActionRef,
				...(command.deadline !== undefined
					? { deadline: command.deadline }
					: undefined),
			});
			break;
		}
		case "BeginClaimBundle": {
			const bundle = requireBundle(state);
			next = refreshBundle(state, bundle);
			emit(events, { type: "ClaimBundleStarted", bundleId: command.bundleId });
			break;
		}
		case "BeginClaimItem": {
			const bundle = requireBundle(state);
			const updated = replaceItem(bundle, command.itemId, (item) =>
				item.status === "pending" ? { ...item, status: "in-progress" } : item,
			);
			next = refreshBundle(state, updated);
			emit(events, { type: "ClaimItemStarted", itemId: command.itemId });
			break;
		}
		case "ObserveClaimItem": {
			const bundle = requireBundle(state);
			const updated = replaceItem(bundle, command.itemId, (item) => {
				if (FINISHED_ITEM_STATUSES.has(item.status)) return item;
				if (command.observedStatus === "expired") {
					return { ...item, status: "expired" satisfies ClaimItemStatus };
				}
				if (command.observedStatus === "claimed") {
					return { ...item, status: "observed" satisfies ClaimItemStatus };
				}
				return item;
			});
			next = refreshBundle(state, updated);
			emit(events, {
				type: "ClaimStatusObserved",
				itemId: command.itemId,
				observedStatus: command.observedStatus,
			});
			break;
		}
		case "VerifyOwnership": {
			const bundle = requireBundle(state);
			const target = bundle.items.find((item) => item.id === command.itemId);
			if (target !== undefined && FINISHED_ITEM_STATUSES.has(target.status))
				break;
			if (!command.verified) {
				const trialEnded = state.lease?.status === "expired";
				const updated = replaceItem(bundle, command.itemId, (item) => {
					const { evidenceRef, ...rest } = item;
					const keepsOwner = trialEnded && evidenceRef !== undefined;
					return {
						...rest,
						...(keepsOwner ? { evidenceRef } : undefined),
						status: (trialEnded && !keepsOwner
							? "expired"
							: "repairable-failure") satisfies ClaimItemStatus,
						failureCode: "CLAIM_NOT_VERIFIED",
					};
				});
				next = refreshBundle(state, updated);
				emit(events, {
					type: "ClaimRepairRequested",
					itemId: command.itemId,
					failureCode: "CLAIM_NOT_VERIFIED",
				});
				break;
			}
			const updated = replaceItem(bundle, command.itemId, (item) => {
				const pending = outstandingObligations(item);
				return {
					...item,
					creatorAuthorityAfterClaim: command.creatorAuthorityAfterClaim,
					evidenceRef: command.evidenceRef,
					status: (pending.length > 0
						? "needs-rotation"
						: "verified") satisfies ClaimItemStatus,
				};
			});
			next = refreshBundle(state, updated);
			emit(events, {
				type: "OwnershipVerified",
				itemId: command.itemId,
				evidenceRef: command.evidenceRef,
			});
			const item = updated.items.find((entry) => entry.id === command.itemId);
			if (
				item !== undefined &&
				outstandingObligations(item).includes("rotate-binding")
			) {
				emit(events, {
					type: "CapabilityBindingRotationRequired",
					itemId: command.itemId,
				});
			}
			break;
		}
		case "RotateCapabilityBinding": {
			const bundle = requireBundle(state);
			const updated = replaceItem(bundle, command.itemId, (item) =>
				markObligationDone(item, "rotate-binding"),
			);
			next = refreshBundle(state, updated);
			emit(events, {
				type: "CapabilityBindingRotated",
				itemId: command.itemId,
				bindingId: command.bindingId,
			});
			break;
		}
		case "RevokeBootstrapAuthority": {
			const bundle = requireBundle(state);
			const updated = replaceItem(bundle, command.itemId, (item) => ({
				...markObligationDone(item, "revoke-bootstrap-authority"),
				creatorAuthorityAfterClaim: "absent",
			}));
			next = refreshBundle(state, updated);
			emit(events, {
				type: "BootstrapAuthorityRevoked",
				itemId: command.itemId,
				evidenceRef: command.evidenceRef,
			});
			break;
		}
		case "AuthorizePostClaimAgent": {
			const bundle = requireBundle(state);
			const updated = replaceItem(bundle, command.itemId, (item) =>
				command.granted ? markObligationDone(item, "reauthorize-agent") : item,
			);
			next = {
				...refreshBundle(state, updated),
				agentAuthorized: command.granted,
			};
			next = refreshBundle(next, updated);
			emit(events, {
				type: command.granted
					? "PostClaimAgentAuthorized"
					: "PostClaimAgentAuthorizationRequested",
				itemId: command.itemId,
			});
			break;
		}
		case "BeginResourceMigration": {
			const bundle = requireBundle(state);
			next = refreshBundle(state, bundle);
			emit(events, {
				type: "ResourceMigrationStarted",
				itemId: command.itemId,
				migrationProfileRef: command.migrationProfileRef,
			});
			break;
		}
		case "RecordMigrationCheckpoint": {
			emit(events, {
				type: "ResourceMigrationCheckpointRecorded",
				itemId: command.itemId,
				checkpoint: command.checkpoint,
			});
			break;
		}
		case "CommitConnectorCutover": {
			const bundle = requireBundle(state);
			const item = bundle.items.find((entry) => entry.id === command.itemId);
			if (item === undefined) {
				throw new ClaimError(
					"CLAIM_REPAIR_REQUIRED",
					`unknown claim item ${command.itemId}`,
				);
			}
			if (item.status !== "verified" && item.status !== "needs-rotation") {
				throw new ClaimError(
					"MIGRATION_VERIFICATION_FAILED",
					`refusing connector cutover for ${command.itemId}: destination is not verified (status ${item.status})`,
				);
			}
			const updated = replaceItem(bundle, command.itemId, (entry) =>
				markObligationDone(entry, "migrate-data"),
			);
			next = refreshBundle(state, updated);
			emit(events, {
				type: "LogicalConnectorCutoverCommitted",
				itemId: command.itemId,
				connectorRef: command.connectorRef,
			});
			break;
		}
		case "CompleteClaimItem": {
			const bundle = requireBundle(state);
			const item = bundle.items.find((entry) => entry.id === command.itemId);
			if (item === undefined) {
				throw new ClaimError(
					"CLAIM_REPAIR_REQUIRED",
					`unknown claim item ${command.itemId}`,
				);
			}
			if (item.status === "completed") break;
			if (item.status === "expired") {
				throw new ClaimError(
					"CLAIM_EXPIRED",
					`claim item ${command.itemId} expired before its ownership was verified`,
				);
			}
			if (item.status !== "verified" && item.status !== "needs-rotation") {
				throw new ClaimError(
					"CLAIM_NOT_VERIFIED",
					`claim item ${command.itemId} cannot complete from status ${item.status}: ownership must be independently verified first`,
				);
			}
			const pending = outstandingObligations(item);
			if (pending.length > 0) {
				throw new ClaimError(
					pending.includes("rotate-binding")
						? "BINDING_ROTATION_REQUIRED"
						: "BOOTSTRAP_AUTHORITY_REMAINS",
					`claim item ${command.itemId} still owes ${pending.join(", ")}`,
				);
			}
			const updated = replaceItem(bundle, command.itemId, (entry) => ({
				...entry,
				status: "completed" satisfies ClaimItemStatus,
			}));
			next = refreshBundle(state, updated);
			emit(events, {
				type: "ClaimItemCompleted",
				itemId: command.itemId,
				at: command.at,
			});
			break;
		}
		case "CompleteClaimBundle": {
			const bundle = requireBundle(state);
			const refreshed = refreshBundle(state, bundle);
			if (refreshed.bundle?.status !== "complete") {
				throw new ClaimError(
					"CLAIM_PARTIALLY_COMPLETED",
					`claim bundle ${command.bundleId} is ${refreshed.bundle?.status ?? "unknown"}; it cannot be reported complete`,
				);
			}
			next = refreshed;
			emit(events, {
				type: "ClaimBundleCompleted",
				bundleId: command.bundleId,
				at: command.at,
			});
			break;
		}
		case "ExpireGuestLease": {
			const lease = state.lease;
			if (
				lease === undefined ||
				lease.id !== command.leaseId ||
				lease.status === "expired" ||
				(!leaseIsDue(lease, command.at) && !everyClaimEnded(state.bundle)) ||
				state.lifecycle === "Destroyed" ||
				state.lifecycle === "Compensating"
			) {
				break;
			}
			const expired: ClaimCoordinatorState = {
				...state,
				lifecycle: everyItemMayBeOwned(state.bundle)
					? state.lifecycle
					: "Expired",
				lease: { ...lease, status: "expired" },
			};
			next =
				state.bundle === undefined
					? expired
					: refreshBundle(expired, expireOpenItems(state.bundle));
			emit(events, {
				type: "GuestLeaseExpired",
				leaseId: command.leaseId,
				at: command.at,
			});
			break;
		}
		case "CompensateFailedClaim": {
			if (state.lifecycle === "Compensating" || state.lifecycle === "Destroyed")
				break;
			next = { ...state, lifecycle: "Compensating" };
			emit(events, {
				type: "ClaimCompensationStarted",
				bundleId: command.bundleId,
				reason: command.reason,
			});
			break;
		}
		case "DestroyGuestDeployment": {
			if (state.lifecycle === "Destroyed") {
				if (state.provisionedSubjects.length > 0)
					next = { ...state, provisionedSubjects: [] };
				break;
			}
			next = {
				...state,
				lifecycle: "Destroyed",
				provisionedSubjects: [],
				...(state.lease !== undefined
					? { lease: { ...state.lease, status: "destroyed" as const } }
					: undefined),
			};
			emit(events, {
				type: "GuestDeploymentDestroyed",
				deploymentRef: command.deploymentRef,
			});
			break;
		}
		case "RetryRepairableClaim": {
			const bundle = requireBundle(state);
			const updated = replaceItem(bundle, command.itemId, (item) => {
				if (item.status !== "repairable-failure") return item;
				const { failureCode: _dropped, ...rest } = item;
				return { ...rest, status: "in-progress" satisfies ClaimItemStatus };
			});
			next = refreshBundle(state, updated);
			emit(events, { type: "ClaimItemStarted", itemId: command.itemId });
			break;
		}
	}

	emitNewCleanupRequests(events, state, next);
	return { state: next, events };
}

function requireBundle(state: ClaimCoordinatorState): ClaimBundle {
	if (state.bundle === undefined) {
		throw new ClaimError(
			"CLAIM_REPAIR_REQUIRED",
			"no claim bundle is attached to this deployment",
		);
	}
	return state.bundle;
}

function markObligationDone(
	item: ClaimItem,
	action: ClaimItem["postClaimActions"][number],
): ClaimItem {
	if (!item.postClaimActions.includes(action)) return item;
	if (item.completedPostClaimActions.includes(action)) return item;
	const completed = [...item.completedPostClaimActions, action];
	const stillPending = item.postClaimActions.filter(
		(entry) => !completed.includes(entry),
	);
	return {
		...item,
		completedPostClaimActions: completed,
		status: (stillPending.length === 0 && item.status === "needs-rotation"
			? "verified"
			: item.status) satisfies ClaimItemStatus,
	};
}

export function attachBundle(
	state: ClaimCoordinatorState,
	bundle: ClaimBundle,
): ClaimCoordinatorState {
	return refreshBundle(state, bundle);
}
