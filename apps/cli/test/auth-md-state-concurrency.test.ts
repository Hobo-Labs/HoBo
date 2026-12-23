import { createHash } from "node:crypto";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	markAuthMdInfrastructureClaim,
	recordAuthMdDeployment,
} from "../src/auth-md-command.js";
import type { PresentedCredential } from "../src/credential-presenter.js";

const homes: string[] = [];
afterEach(async () => {
	await Promise.all(
		homes.splice(0).map((home) => rm(home, { recursive: true, force: true })),
	);
});

async function registered() {
	const home = await mkdtemp(join(tmpdir(), "hobo-authmd-concurrent-"));
	homes.push(home);
	const resource = "https://broker.example/";
	const registrationRef = "agent-one";
	const binding = {
		sessionId: "session-a",
		tenantId: "tenant-a",
		projectId: "project-a",
		audience: "broker-api",
		service: resource,
	};
	const state = {
		schemaVersion: "hobo.cli-authmd/v2",
		resource,
		registrationRef,
		binding,
		preClaimScopes: ["deploy:write"],
		postClaimScopesOffered: ["deploy:write"],
		identityAssertion: "unexchanged-test-assertion",
		assertionExpiresAt: new Date(Date.now() + 60_000).toISOString(),
		issuedAt: new Date().toISOString(),
		principal: {
			registrationRef,
			phase: "human-bound",
			humanSubject: "human-owner",
			binding,
			preClaimScopes: ["deploy:write"],
			postClaimScopes: ["deploy:write"],
			claimedAt: new Date().toISOString(),
			rotateAfterInfrastructureClaim: true,
			rotationSatisfied: true,
		},
	};
	const registrations = join(home, "auth-md", "registrations");
	await mkdir(registrations, { recursive: true, mode: 0o700 });
	const file = join(
		registrations,
		`${createHash("sha256")
			.update(JSON.stringify([resource, registrationRef]))
			.digest("hex")}.json`,
	);
	await writeFile(file, JSON.stringify(state), { mode: 0o600 });
	const credential: PresentedCredential = {
		scheme: "bearer-session",
		principal: { kind: "agent", id: registrationRef },
		tenant: binding.tenantId,
		audience: binding.audience,
		accessToken: "not-exchanged",
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
		metadata: { protocol: "auth.md", resource },
	};
	return { home, registrations, file, state, resource, binding, credential };
}

it("preserves simultaneous deployment bindings and ownership rotation gates", async () => {
	const { home, file, resource, binding, credential } = await registered();
	const deployments = ["deployment-a", "deployment-b", "deployment-c"];
	await Promise.all(
		deployments.map((id) => recordAuthMdDeployment(home, credential, id)),
	);
	await Promise.all(
		deployments.map((id) => markAuthMdInfrastructureClaim(home, resource, id)),
	);
	const stored = JSON.parse(await readFile(file, "utf8"));
	expect(stored.deployments.sort()).toEqual(deployments);
	expect(stored.ownedDeployments.sort()).toEqual(deployments);
	expect(stored.binding).toEqual(binding);
	expect(stored.principal.rotationSatisfied).toBe(false);
});

it("refuses a stored registration whose parts do not agree, and leaves it as it was", async () => {
	const { home, file, state, credential } = await registered();
	const initiation = {
		registrationRef: state.registrationRef,
		claimAttemptRef: "attempt-1",
		claimUrl: "https://broker.example/claim",
		humanSubject: "human-owner",
		expiresAt: state.assertionExpiresAt,
		requestedPostClaimScopes: ["deploy:write"],
		intervalSeconds: 5,
		userCode: "ABCD-1234",
	};
	const { principal } = state;
	for (const [reason, damaged] of [
		["mismatched", { schemaVersion: "hobo.cli-authmd/v1" }],
		["mismatched", { registrationRef: "agent-two" }],
		["mismatched", { identityAssertion: 1 }],
		["auth.md object", { binding: "tenant-a" }],
		["nonempty", { binding: { ...state.binding, tenantId: "" } }],
		["no identity assertion", { identityAssertion: "" }],
		["principal phase", { principal: { ...principal, phase: "pre-claim" } }],
		[
			"does not match registration",
			{ principal: { ...principal, registrationRef: "agent-two" } },
		],
		[
			"does not match registration",
			{ principal: { ...principal, postClaimScopes: ["admin:write"] } },
		],
		["polling interval", { initiation: { ...initiation, intervalSeconds: 0 } }],
		[
			"claim does not match",
			{ initiation: { ...initiation, registrationRef: "agent-two" } },
		],
		[
			"claim does not match",
			{
				initiation: {
					...initiation,
					requestedPostClaimScopes: ["admin:write"],
				},
			},
		],
		["identifiers", { deployments: "deployment-a" }],
		["lacks its deployment binding", { ownedDeployments: ["deployment-a"] }],
	] as const) {
		const text = JSON.stringify({ ...state, ...damaged });
		await writeFile(file, text);
		await expect(
			recordAuthMdDeployment(home, credential, "deployment-b"),
			JSON.stringify(damaged),
		).rejects.toThrow(reason);
		expect(await readFile(file, "utf8")).toBe(text);
	}
	await writeFile(file, JSON.stringify({ ...state, initiation }));
	await recordAuthMdDeployment(home, credential, "deployment-b");
	await chmod(file, 0o644);
	await expect(
		recordAuthMdDeployment(home, credential, "deployment-c"),
	).rejects.toThrow("owner-only");
});

it("marks an infrastructure claim only on the deployment's own registration", async () => {
	const { home, registrations, file, state, resource, credential } =
		await registered();
	await recordAuthMdDeployment(home, credential, "deployment-a");
	const before = await readFile(file, "utf8");
	await writeFile(join(registrations, "interrupted.tmp"), "{");
	await writeFile(
		join(registrations, "elsewhere.json"),
		JSON.stringify({ ...state, resource: "https://other.example/" }),
		{ mode: 0o600 },
	);
	await markAuthMdInfrastructureClaim(home, resource, "deployment-z");
	expect(await readFile(file, "utf8")).toBe(before);
	await markAuthMdInfrastructureClaim(home, resource, "deployment-a");
	expect(JSON.parse(await readFile(file, "utf8")).ownedDeployments).toEqual([
		"deployment-a",
	]);
	const empty = await mkdtemp(join(tmpdir(), "hobo-authmd-empty-"));
	homes.push(empty);
	await markAuthMdInfrastructureClaim(empty, resource, "deployment-a");
});
