import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { DEFAULT_TENANT } from "@hobo/commands";
import {
	BudgetIdentitySchema,
	BudgetLedgerSnapshotSchema,
	createSqliteBudgetAdmissionAuthority,
	HostingQuoteComponentSchema,
	HostingQuoteSchema,
} from "@hobo-labs/engine/matching/broker";
import {
	type ServerHold,
	type ServerProject,
	serverDirectory,
} from "./dedicated-server-journal.js";

const LEDGER_VALID_UNTIL = "9999-12-31T00:00:00.000Z";
const iso = (ms: number) => new Date(ms).toISOString();

function withLedger<T>(
	project: ServerProject,
	hold: ServerHold,
	nowMs: number,
	use: (
		authority: ReturnType<typeof createSqliteBudgetAdmissionAuthority>,
		identity: ReturnType<typeof identityOf>,
	) => T,
): T {
	const identity = identityOf(hold);
	const authority = createSqliteBudgetAdmissionAuthority({
		now: () => iso(nowMs),
		path: join(
			serverDirectory(project),
			`funds-${hold.offerDigest.slice("sha256:".length)}.sqlite`,
		),
		snapshot: create(BudgetLedgerSnapshotSchema, {
			identity,
			limitMicros: hold.terms.maximumUsdMicros,
			observedAt: iso(hold.startedAtMs),
			validUntil: LEDGER_VALID_UNTIL,
		}),
	});
	try {
		return use(authority, identity);
	} finally {
		authority.close();
	}
}

function identityOf(hold: ServerHold) {
	return create(BudgetIdentitySchema, {
		tenantId: DEFAULT_TENANT,
		budgetId: hold.offerDigest,
		periodId: "server-term",
		policyRevision: "accepted-offer",
	});
}

export function holdServerFunds(
	project: ServerProject,
	hold: ServerHold,
	nowMs: number,
): void {
	withLedger(project, hold, nowMs, (authority, identity) => {
		const request = {
			reservationId: hold.offerDigest,
			requestDigest: hold.offerDigest,
		};
		const now = iso(nowMs);
		if (authority.lookup(hold.offerDigest) === undefined)
			authority.reserve({
				...request,
				identity,
				quote: create(HostingQuoteSchema, {
					quoteId: hold.offerDigest,
					yardId: hold.productId,
					providerId: hold.providerId,
					ownerTenantId: DEFAULT_TENANT,
					requestDigest: hold.offerDigest,
					currency: "USD",
					totalMicros: hold.heldUsdMicros,
					liabilityBoundMicros: hold.heldUsdMicros,
					components: [
						create(HostingQuoteComponentSchema, {
							name: hold.terms.size,
							costMicros: hold.heldUsdMicros,
						}),
					],
					observedAt: iso(hold.startedAtMs),
					validUntil: iso(hold.endsAtMs),
				}),
				expectedSeq: authority.read(now).seq,
				now,
			});
		authority.claimExecution({ ...request, executionDigest: hold.offerDigest });
	});
}

export function markServerFundsUncertain(
	project: ServerProject,
	hold: ServerHold,
	nowMs: number,
): void {
	withLedger(project, hold, nowMs, (authority) =>
		authority.uncertain(hold.offerDigest),
	);
}

export function settleUnusedServerFunds(
	project: ServerProject,
	hold: ServerHold,
	nowMs: number,
): boolean {
	return withLedger(project, hold, nowMs, (authority) => {
		const status = authority.lookup(hold.offerDigest)?.status;
		if (status !== "held") return status === undefined;
		const evidence = `server-never-created:${hold.offerDigest}:${nowMs}`;
		authority.settle(hold.offerDigest, 0, {
			usageEvidenceRef: evidence,
			sourceStoppedEvidenceRef: evidence,
		});
		return true;
	});
}

export function serverFundsState(project: ServerProject, hold: ServerHold) {
	return withLedger(project, hold, hold.startedAtMs, (authority) =>
		authority.lookup(hold.offerDigest),
	);
}
