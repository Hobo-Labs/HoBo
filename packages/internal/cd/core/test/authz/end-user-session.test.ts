import { createPermissiveDefaultPack, definePolicyRule } from "@hobo/contracts";
import {
	authorizeSession,
	type SessionGrant,
	type SessionRequest,
} from "@hobo/identity-core";
import { describe, expect, it } from "vitest";
import { createCdAuthorizer } from "../../src/authz/authorizer.js";
import type { CdContext } from "../../src/ports.js";
import { clock, MemoryEventStore, T0, TENANT } from "./memory-store.js";

const BUILD = "build-1";
const open = createPermissiveDefaultPack();
const station = {
	...open,
	id: "station.acme",
	version: "3",
	rules: [
		...open.rules,
		definePolicyRule({
			id: "station.acme/no-intern-promote",
			when: ({ action, subject }) =>
				action === "cd.promote" && subject.id === "intern@acme",
			decide: () => ({ effect: "deny", reason: "interns may not promote" }),
		}),
	],
};

function session(principal: CdContext["principal"]) {
	const binding = {
		issuer: "https://identity.example",
		audience: "hobo-cd",
		relay: "https://relay.example",
		tenant: TENANT,
		project: "shop",
		owner: "ops@acme",
		actor: principal,
		version: 1,
	};
	const scope = [{ port: "cd", resource: BUILD, verbs: ["promote"] }];
	const expiry = { expiresAtMs: T0 + 1, revoked: false };
	const request: SessionRequest = {
		...binding,
		owner: principal.kind === "user" ? principal.id : binding.owner,
		handle: "session-1",
		port: "cd",
		resource: BUILD,
		verb: "promote",
	};
	const grant: SessionGrant = {
		...binding,
		owner: request.owner,
		...expiry,
		scope,
		delegation: { ...expiry, scope },
	};
	return { request, grant };
}

async function promote(
	principal: CdContext["principal"],
	change: Partial<SessionGrant> = {},
) {
	const { now } = clock();
	const { request, grant } = session(principal);
	const authz = createCdAuthorizer({
		store: new MemoryEventStore(now),
		tenant: TENANT,
		now,
		policyPack: station,
	});
	const verify = async () => ({ ...grant, ...change });
	const admitted = await authorizeSession(request, { verify }, now);
	if (admitted === "authorized")
		await authz.authorize(
			"promote",
			{ buildId: BUILD },
			{ tenant: TENANT, principal, now },
		);
	const decisions = await authz.decisions({ kind: "cd.build", id: BUILD });
	return {
		admitted,
		decisions: decisions.map((d) => [d.principal, d.effect, d.packVersion]),
	};
}

describe("an end-user session through the Station policy pack", () => {
	it.each([
		["a user", { kind: "user", id: "ops@acme" }, "allow"],
		["a user the Station refuses", { kind: "user", id: "intern@acme" }, "deny"],
		["an agent", { kind: "agent", id: "agent-7" }, "require-approval"],
	] as const)("decides a promotion by %s", async (_name, principal, effect) => {
		expect(await promote(principal)).toEqual({
			admitted: "authorized",
			decisions: [[`${principal.kind}:${principal.id}`, effect, "3"]],
		});
	});

	it.each([
		["revoked", { revoked: true }],
		["expired", { expiresAtMs: T0 }],
		["without a scope", { scope: [] }],
	])("asks the pack nothing when the grant is %s", async (_name, change) => {
		expect(await promote({ kind: "user", id: "ops@acme" }, change)).toEqual({
			admitted: "denied",
			decisions: [],
		});
	});
});
