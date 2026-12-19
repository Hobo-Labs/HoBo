import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root =
	process.env.AUTHORITY_BINDING_VERIFY_DISPATCHER_ROOT ??
	path.resolve("packages/internal/economics/dispatcher");
const { createReservationLedger } = await import(
	pathToFileURL(path.join(root, "src/index.ts")).href
);
const { OWNER, identityService, issuePrincipal } = await import(
	pathToFileURL(path.join(root, "test/fixtures/reservation-principals.ts"))
		.href
);
type Principal = Awaited<ReturnType<typeof issuePrincipal>>;

type Caller =
	| "owner"
	| "otherSubject"
	| "otherTenant"
	| "otherNamespace"
	| "rotatedSuccessor"
	| "renewedPredecessor"
	| "revoked";
const callers: readonly Caller[] = [
	"owner",
	"otherSubject",
	"otherTenant",
	"otherNamespace",
	"rotatedSuccessor",
	"renewedPredecessor",
	"revoked",
];
const settlers: readonly Caller[] = [
	"owner",
	"rotatedSuccessor",
	"renewedPredecessor",
];

function ledger() {
	return createReservationLedger(
		{
			view: "CreditLedgerView",
			seq: 0,
			asOf: "2026-06-27T00:00:00.000Z",
			accounts: [
				{
					providerId: "p1",
					dimension: "runner.minutes",
					currency: "USD",
					listUnitCost: 0,
					freeHeadroom: 1000,
				},
			],
		},
		{ identity: identityService },
	);
}

let run = 0;
async function scenario(caller: Caller, settleFirst: boolean) {
	run += 1;
	const agentName = `model-owner-${run}`;
	const owner: Principal = await issuePrincipal({ ...OWNER, agentName });
	const at = new Date(Date.parse(owner.expiresAt) - 60_000).toISOString();
	const reservations = ledger();
	const reserved = reservations.reserve({
		principal: owner,
		now: at,
		expectedSeq: 0,
		reservationId: "r1",
		providerId: "p1",
		dimension: "runner.minutes",
	});
	assert.equal(reserved.ok, true);
	const rotate = async () => {
		const rotated = await identityService.rotateSvid({
			identityId: owner.identityId,
			now: at,
		});
		assert.equal(rotated.status, "rotated");
		return rotated.svid as Principal;
	};
	const principals: Record<Caller, () => Promise<Principal>> = {
		owner: async () => owner,
		otherSubject: () =>
			issuePrincipal({ ...OWNER, agentName: `${agentName}-other` }),
		otherTenant: () =>
			issuePrincipal({ ...OWNER, agentName, tenant: "tenant-b" }),
		otherNamespace: () =>
			issuePrincipal({ ...OWNER, agentName, audience: "hobo-elsewhere" }),
		rotatedSuccessor: rotate,
		renewedPredecessor: async () => {
			await rotate();
			return owner;
		},
		revoked: async () => {
			identityService.revokeSvid({
				identityId: owner.identityId,
				reason: "compromised",
				now: at,
			});
			return owner;
		},
	};
	if (settleFirst) {
		const first = reservations.release({
			reservation: reserved.capability,
			principal: owner,
			now: at,
		});
		assert.equal(first.ok, true);
	}
	const by = await principals[caller]();
	const before = reservations.snapshot();
	const result = reservations.release({
		reservation: reserved.capability,
		principal: by,
		now: at,
	});
	const allowed = !settleFirst && settlers.includes(caller);
	assert.equal(
		result.ok,
		allowed,
		`${caller} ${settleFirst ? "after settlement" : "first"}: ${JSON.stringify(result)}`,
	);
	if (!allowed) assert.deepEqual(reservations.snapshot(), before);
}

for (const caller of callers)
	for (const settleFirst of [false, true]) await scenario(caller, settleFirst);
console.log(
	`PASS: dispatcher reservations settle exactly as AuthorityBinding allows (${callers.length * 2} traces)`,
);
