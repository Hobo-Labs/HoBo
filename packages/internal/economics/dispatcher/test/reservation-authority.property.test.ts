import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	createReservationLedger,
	DISPATCH_EVENTS,
	type Principal,
	type ReservationCapability,
	type ReservationLedger,
} from "../src/dispatcher.js";
import {
	identityService,
	issuePrincipal,
	OWNER,
	PRINCIPAL_NOW,
} from "./fixtures/reservation-principals.js";

const principals: readonly Principal[] = await Promise.all([
	issuePrincipal(OWNER),
	issuePrincipal({ ...OWNER, agentName: "another-agent" }),
	issuePrincipal({ ...OWNER, tenant: "tenant-b" }),
	issuePrincipal({ ...OWNER, audience: "another-namespace" }),
]);
const RESERVATION_IDS = ["r-0", "r-1", "r-2"] as const;
type ReservationId = (typeof RESERVATION_IDS)[number];
type Status = "pending" | "running" | "confirmed" | "released";

type Model = {
	reservations: Map<ReservationId, { owner: number; status: Status }>;
};

type Real = {
	ledger: ReservationLedger;
	held: Map<ReservationId, ReservationCapability>;
};

function sameAuthority(left: Principal, right: Principal): boolean {
	return (
		left.authority.subject === right.authority.subject &&
		left.authority.tenant === right.authority.tenant &&
		left.authority.namespace === right.authority.namespace
	);
}

function ownerMatches(model: Model, id: ReservationId, by: number): boolean {
	const owner = model.reservations.get(id)?.owner;
	return (
		owner !== undefined && sameAuthority(principals[owner], principals[by])
	);
}

function at(by: number) {
	return { principal: principals[by], now: PRINCIPAL_NOW };
}

function expectRefusedWithoutEffect(
	real: Real,
	run: () => { ok: boolean; status: string },
) {
	const before = real.ledger.snapshot();
	const events = real.ledger.events().length;
	const result = run();
	expect(result.ok).toBe(false);
	expect(result.status).toBe("not-authorized");
	expect(real.ledger.snapshot()).toEqual(before);
	expect(real.ledger.events()).toHaveLength(events);
}

class Reserve implements fc.Command<Model, Real> {
	constructor(
		readonly id: ReservationId,
		readonly by: number,
	) {}
	check = () => true;
	run(model: Model, real: Real) {
		const existing = model.reservations.get(this.id);
		const request = {
			...at(this.by),
			providerId: "p1",
			dimension: "runner.minutes",
			reservationId: this.id,
			units: 1,
			expectedSeq: real.ledger.snapshot().seq,
		};
		if (existing && !ownerMatches(model, this.id, this.by)) {
			expectRefusedWithoutEffect(real, () => real.ledger.reserve(request));
			return;
		}
		const result = real.ledger.reserve(request);
		if (existing && existing.status !== "pending") {
			expect(result.status).toBe("reservation-terminal");
			return;
		}
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.capability.authority.subject).toBe(
			principals[this.by].authority.subject,
		);
		if (!existing)
			model.reservations.set(this.id, { owner: this.by, status: "pending" });
		real.held.set(this.id, result.capability);
	}
	toString = () => `reserve(${this.id}, by ${this.by})`;
}

class Use implements fc.Command<Model, Real> {
	constructor(
		readonly verb: "start" | "confirm" | "release",
		readonly id: ReservationId,
		readonly by: number,
	) {}
	check = (model: Model) => model.reservations.has(this.id);
	run(model: Model, real: Real) {
		const reservation = real.held.get(this.id);
		const request = { ...at(this.by), reservation };
		const call = () =>
			this.verb === "start"
				? real.ledger.start(request)
				: this.verb === "confirm"
					? real.ledger.confirm({
							...request,
							actualCost: 0,
							usageFinalized: true,
							usageEvidenceRef: `usage:${this.id}`,
						})
					: real.ledger.release(request);
		if (!ownerMatches(model, this.id, this.by)) {
			expectRefusedWithoutEffect(real, call);
			return;
		}
		const entry = model.reservations.get(this.id);
		const result = call();
		const next = transition(this.verb, entry.status);
		expect(result.ok).toBe(next !== undefined);
		if (next) entry.status = next;
	}
	toString = () => `${this.verb}(${this.id}, by ${this.by})`;
}

class ForgedUse implements fc.Command<Model, Real> {
	constructor(readonly id: ReservationId) {}
	check = (model: Model) => model.reservations.has(this.id);
	run(model: Model, real: Real) {
		const held = real.held.get(this.id);
		const copy = { ...held };
		const owner = model.reservations.get(this.id).owner;
		expectRefusedWithoutEffect(real, () =>
			real.ledger.release({
				...at(owner),
				reservation: copy,
			}),
		);
	}
	toString = () => `forged-release(${this.id})`;
}

function transition(
	verb: "start" | "confirm" | "release",
	status: Status,
): Status | undefined {
	if (verb === "start")
		return status === "pending" || status === "running" ? "running" : undefined;
	if (verb === "confirm")
		return status === "pending" || status === "running"
			? "confirmed"
			: undefined;
	return status === "pending" ? "released" : undefined;
}

const principal = fc.integer({ min: 0, max: principals.length - 1 });
const reservationId = fc.constantFrom(...RESERVATION_IDS);
const commands = [
	fc.tuple(reservationId, principal).map(([id, by]) => new Reserve(id, by)),
	fc
		.tuple(
			fc.constantFrom("start", "confirm", "release" as const),
			reservationId,
			principal,
		)
		.map(([verb, id, by]) => new Use(verb, id, by)),
	reservationId.map((id) => new ForgedUse(id)),
];

function freshLedger(): ReservationLedger {
	return createReservationLedger(
		{
			view: "CreditLedgerView",
			seq: 0,
			asOf: PRINCIPAL_NOW,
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

const expectedDenials = [
	"authorized",
	"subject-mismatch",
	"subject-mismatch",
	"namespace-mismatch",
];

describe("reservation capabilities", () => {
	it("are usable only by their principal, and settle at most once", () => {
		fc.assert(
			fc.property(fc.commands(commands, { maxCommands: 40 }), (program) => {
				const ledger = freshLedger();
				fc.modelRun(
					() => ({
						model: { reservations: new Map() },
						real: { ledger, held: new Map() },
					}),
					program,
				);
				const settlements = ledger
					.events()
					.filter(
						(event) =>
							event.type === DISPATCH_EVENTS.ReservationConfirmed ||
							event.type === DISPATCH_EVENTS.ReservationReleased,
					)
					.map(
						(event) => (event.data as { reservationId: string }).reservationId,
					);
				expect(new Set(settlements).size).toBe(settlements.length);
			}),
			{ numRuns: 200, seed: 1225 },
		);
	});

	it("refuses another agent, another tenant and another namespace", () => {
		for (const [index, other] of principals.entries()) {
			const ledger = freshLedger();
			const reserved = ledger.reserve({
				...at(0),
				providerId: "p1",
				dimension: "runner.minutes",
				reservationId: "r-0",
				expectedSeq: 0,
			});
			if (!reserved.ok) throw new Error(reserved.status);
			const result = ledger.release({
				reservation: reserved.capability,
				principal: other,
				now: PRINCIPAL_NOW,
			});
			expect(result).toMatchObject(
				index === 0
					? { ok: true }
					: { ok: false, reason: expectedDenials[index] },
			);
		}
	});

	it("refuses a revoked principal and accepts the owner's rotated successor", async () => {
		const spec = { ...OWNER, agentName: "rotating-agent" };
		const principal = await issuePrincipal(spec);
		const ledger = freshLedger();
		const reserve = (reservationId: string) =>
			ledger.reserve({
				principal,
				now: PRINCIPAL_NOW,
				providerId: "p1",
				dimension: "runner.minutes",
				reservationId,
				expectedSeq: ledger.snapshot().seq,
			});
		const first = reserve("r-rotated");
		const second = reserve("r-revoked");
		if (!first.ok || !second.ok) throw new Error("reservation refused");
		const rotateAt = new Date(
			Date.parse(principal.expiresAt) - 60_000,
		).toISOString();
		const rotated = await identityService.rotateSvid({
			identityId: principal.identityId,
			now: rotateAt,
		});
		if (rotated.status !== "rotated") throw new Error(rotated.reason);
		expect(
			ledger.release({
				reservation: first.capability,
				principal: rotated.svid,
				now: rotateAt,
			}),
		).toMatchObject({ ok: true, status: "released" });
		identityService.revokeSvid({
			identityId: rotated.svid.identityId,
			reason: "compromised",
			now: rotateAt,
		});
		const before = ledger.snapshot();
		expect(
			ledger.release({
				reservation: second.capability,
				principal: rotated.svid,
				now: rotateAt,
			}),
		).toMatchObject({ ok: false, reason: "principal-not-current" });
		expect(ledger.snapshot()).toEqual(before);
	});
});
