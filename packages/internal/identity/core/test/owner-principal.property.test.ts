import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	authorizeUse,
	createCapabilityMint,
	createOwnerAuthority,
	type OwnerAuthority,
	type OwnerPrincipal,
} from "../src/index.js";

const NOW = "2026-06-27T00:00:00.000Z";
const LATER = "2026-06-27T01:00:00.000Z";
const SUBJECTS = ["owner:ada", "owner:bob"] as const;
const TENANTS = ["tenant-a", "tenant-b"] as const;
const NAMESPACES = ["project-a", "project-b"] as const;

type Issued = {
	principal: OwnerPrincipal;
	authority: number;
	ended: boolean;
	expiresAt: string;
};

const step = fc.oneof(
	fc.record({
		kind: fc.constant("issue" as const),
		authority: fc.nat(1),
		subject: fc.constantFrom(...SUBJECTS),
		tenant: fc.constantFrom(...TENANTS),
		namespace: fc.constantFrom(...NAMESPACES),
		expiresAt: fc.constantFrom(NOW, LATER),
	}),
	fc.record({
		kind: fc.constant("end" as const),
		target: fc.nat(),
		by: fc.nat(1),
	}),
	fc.record({
		kind: fc.constant("check" as const),
		target: fc.nat(),
		by: fc.nat(1),
		forged: fc.boolean(),
	}),
);

describe("owner principals", () => {
	it("are current only at their own authority, before expiry and until ended", () => {
		fc.assert(
			fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
				const authorities: OwnerAuthority[] = [
					createOwnerAuthority(),
					createOwnerAuthority(),
				];
				const issued: Issued[] = [];
				for (const action of steps) {
					if (action.kind === "issue") {
						issued.push({
							principal: authorities[action.authority].issue({
								subject: action.subject,
								tenant: action.tenant,
								namespace: action.namespace,
								scope: [],
								expiresAt: action.expiresAt,
							}),
							authority: action.authority,
							ended: false,
							expiresAt: action.expiresAt,
						});
						continue;
					}
					if (issued.length === 0) continue;
					const target = issued[action.target % issued.length];
					if (action.kind === "end") {
						authorities[action.by].end(target.principal);
						if (action.by === target.authority) target.ended = true;
						continue;
					}
					const presented = action.forged
						? { ...target.principal }
						: target.principal;
					const now = "2026-06-27T00:30:00.000Z";
					expect(authorities[action.by].isCurrent(presented, now)).toBe(
						!action.forged &&
							action.by === target.authority &&
							!target.ended &&
							Date.parse(now) < Date.parse(target.expiresAt),
					);
				}
			}),
			{ numRuns: 200, seed: 1225 },
		);
	});

	it("authorizes a capability only for the owner it was minted to", () => {
		const owners = createOwnerAuthority();
		const actions = createCapabilityMint("claim-action");
		const principal = (subject: string, tenant: string, namespace: string) =>
			owners.issue({ subject, tenant, namespace, scope: [], expiresAt: LATER });
		const action = actions.mint(
			{
				subject: "owner:ada",
				tenant: "tenant-a",
				namespace: "project-a",
				scope: [],
				expiresAt: LATER,
			},
			{},
		);
		expect(
			[
				principal("owner:ada", "tenant-a", "project-a"),
				principal("owner:bob", "tenant-a", "project-a"),
				principal("owner:ada", "tenant-b", "project-a"),
				principal("owner:ada", "tenant-a", "project-b"),
			].map((caller) => authorizeUse(action, caller, NOW)),
		).toEqual([
			"authorized",
			"subject-mismatch",
			"tenant-mismatch",
			"namespace-mismatch",
		]);
	});

	it("refuses to issue without a subject, tenant, namespace or expiry", () => {
		const owners = createOwnerAuthority();
		const base = {
			subject: "owner:ada",
			tenant: "tenant-a",
			namespace: "project-a",
			scope: [],
			expiresAt: LATER,
		};
		for (const broken of [
			{ subject: "" },
			{ tenant: "" },
			{ namespace: "" },
			{ expiresAt: "soon" },
		])
			expect(() => owners.issue({ ...base, ...broken })).toThrow(TypeError);
	});
});
