import { createVerify, generateKeyPairSync } from "node:crypto";
import type { PactDocument } from "@hobo/testing-contract-harness";
import { afterEach, expect, it } from "vitest";
import {
	verifyConvertedGithubApp,
	verifyStoredGithubApp,
} from "../src/github-app-manifest-validation.js";
import { loadPackagePact, pactWorlds } from "./support/pact-world.js";

const VERIFICATION = loadPackagePact("github-app-verification.pact.json");
const worlds = pactWorlds();

afterEach(() => worlds.assertHonoured());

function recorded(...descriptions: readonly string[]): PactDocument {
	const interactions = VERIFICATION.interactions.filter((interaction) =>
		descriptions.includes(interaction.description),
	);
	expect(interactions).toHaveLength(descriptions.length);
	return { ...VERIFICATION, interactions };
}

const liveApp = (state: string) => `read the authenticated App ${state}`;
const liveHook = (state: string) =>
	`read the App's webhook configuration ${state}`;

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	privateKeyEncoding: { type: "pkcs1", format: "pem" },
	publicKeyEncoding: { type: "spki", format: "pem" },
});
const origin = "https://ci.hobo.test";
function app() {
	return {
		id: 42,
		slug: "hobo-ci",
		owner: { id: 123, type: "User" },
		external_url: origin,
		permissions: {
			actions: "write",
			checks: "read",
			administration: "write",
			contents: "write",
			workflows: "write",
			metadata: "read",
			pull_requests: "write",
			members: "read",
		},
		events: ["workflow_job", "workflow_run"],
	};
}
type FixtureObject =
	| ReturnType<typeof app>
	| (Omit<ReturnType<typeof app>, "permissions"> & { permissions: undefined });
function fixture(
	metadata: FixtureObject = app(),
	live = "as reviewed",
	config = "as reviewed",
	ownerType?: "User" | "Organization",
) {
	const world = worlds.open(recorded(liveApp(live), liveHook(config)));
	const calls: string[] = [];
	return {
		calls,
		run: (verify: typeof verifyConvertedGithubApp = verifyConvertedGithubApp) =>
			verify({
				appId: 42,
				pem: privateKey,
				metadata,
				expectedOrigin: origin,
				expectedOwnerId: 123,
				...(ownerType ? { expectedOwnerType: ownerType } : undefined),
				now: () => 2_000_000,
				fetch: async (url, init) => {
					const path = String(url);
					calls.push(path);
					expect(init?.redirect).toBe("error");
					const token = new Headers(init?.headers)
						.get("authorization")
						?.slice(7);
					if (!token) throw new Error("missing signed token");
					const parts = token.split(".");
					const payload = JSON.parse(
						Buffer.from(parts[1] ?? "", "base64url").toString(),
					);
					expect(payload).toEqual({ iat: 1940, exp: 2540, iss: "42" });
					expect(
						createVerify("RSA-SHA256")
							.update(`${parts[0]}.${parts[1]}`)
							.verify(publicKey, Buffer.from(parts[2] ?? "", "base64url")),
					).toBe(true);
					return world.fetchImpl(url, init);
				},
			}),
	};
}

it("verifies the converted owner, signed App identity, reviewed manifest and webhook", async () => {
	const f = fixture();
	await expect(f.run()).resolves.toBeUndefined();
	expect(f.calls).toEqual([
		"https://api.github.com/app",
		"https://api.github.com/app/hook/config",
	]);
});

it("rejects malformed or escalated conversion metadata before network access", async () => {
	for (const invalid of [
		{ ...app(), owner: { id: 124, type: "User" } },
		{ ...app(), id: 43 },
		{ ...app(), external_url: "https://attacker.test" },
		{ ...app(), external_url: `${origin}/?redirect=1` },
		{ ...app(), events: ["workflow_job"] },
		{ ...app(), events: ["workflow_job", "workflow_run", "push"] },
		{ ...app(), permissions: { ...app().permissions, secrets: "write" } },
		{ ...app(), permissions: { ...app().permissions, administration: "read" } },
		{ ...app(), permissions: undefined },
	]) {
		const f = fixture(invalid);
		await expect(f.run()).rejects.toThrow();
		expect(f.calls).toEqual([]);
	}
});

it("rejects changed App identity, permissions, events or webhook configuration", async () => {
	for (const [live, config] of [
		["after its slug changed", "as reviewed"],
		["after its owner changed", "as reviewed"],
		["with write access to members", "as reviewed"],
		["with a repeated event subscription", "as reviewed"],
		["as reviewed", "delivering to another host"],
		["as reviewed", "delivering with a query string"],
		["as reviewed", "with TLS verification off"],
		["as reviewed", "delivering form-encoded payloads"],
	])
		await expect(fixture(app(), live, config).run()).rejects.toThrow();
});

it("fails closed on invalid signing keys and GitHub verification errors", async () => {
	await expect(
		verifyConvertedGithubApp({
			appId: 42,
			pem: "invalid-key",
			metadata: app(),
			expectedOrigin: origin,
			expectedOwnerId: 123,
		}),
	).rejects.toThrow();
	const refused = worlds.open(
		recorded("an App JWT GitHub cannot verify is refused"),
	);
	await expect(
		verifyConvertedGithubApp({
			appId: 42,
			pem: privateKey,
			metadata: app(),
			expectedOrigin: origin,
			expectedOwnerId: 123,
			fetch: refused.fetchImpl,
		}),
	).rejects.toThrow("GitHub App verification failed");
	expect(refused.calls).toHaveLength(1);
});

it("accepts an App owned by an organization, matched by the organization's id", async () => {
	const org = { ...app(), owner: { id: 123, type: "Organization" } };
	await expect(
		fixture(
			org,
			"owned by an organization",
			"as reviewed",
			"Organization",
		).run(),
	).resolves.toBeUndefined();
});

it("retains user-only verification when the caller does not opt into organizations", async () => {
	const org = { ...app(), owner: { id: 123, type: "Organization" } };
	const check = fixture(org, "owned by an organization");
	await expect(check.run()).rejects.toThrow(
		"does not match reviewed configuration",
	);
	expect(check.calls).toEqual([]);
});

it("refuses an organization-owned App whose id is not the one that asked", async () => {
	const other = { ...app(), owner: { id: 999, type: "Organization" } };
	const check = fixture(other, "as reviewed", "as reviewed", "Organization");
	await expect(check.run()).rejects.toThrow(
		"does not match reviewed configuration",
	);
	expect(check.calls).toEqual([]);
});

it("holds the owner type when the caller pins it", async () => {
	const org = { ...app(), owner: { id: 123, type: "Organization" } };
	const check = fixture(org, "owned by an organization", "as reviewed", "User");
	await expect(check.run()).rejects.toThrow(
		"does not match reviewed configuration",
	);
	expect(check.calls).toEqual([]);
});

it("requires explicit, exact organization runner access only on stored Apps", async () => {
	const permissions = {
		...app().permissions,
		organization_self_hosted_runners: "write",
	};
	const registered = { ...app(), permissions };
	const withRunners: typeof verifyConvertedGithubApp = (options) =>
		verifyStoredGithubApp({ ...options, organizationRunners: true });
	const plain = fixture(app(), "with organization runner access");
	await expect(plain.run(verifyStoredGithubApp)).rejects.toThrow(
		"does not match",
	);
	await expect(fixture().run(verifyStoredGithubApp)).resolves.toBeUndefined();
	const conversion = fixture(registered, "with organization runner access");
	await expect(
		conversion.run((options) => {
			const forwarded = { ...options, organizationRunners: true };
			return verifyConvertedGithubApp(forwarded);
		}),
	).rejects.toThrow("does not match");
	expect(conversion.calls).toEqual([]);
	const signed = fixture(app(), "with organization runner access");
	await expect(signed.run(withRunners)).resolves.toBeUndefined();
	expect(signed.calls).toEqual([
		"https://api.github.com/app",
		"https://api.github.com/app/hook/config",
	]);
	for (const drift of [
		"as reviewed",
		"with read-only organization runner access",
		"with organization runner and secrets access",
		"with organization runner access under another owner",
	]) {
		await expect(fixture(app(), drift).run(withRunners)).rejects.toThrow(
			"does not match",
		);
	}
	await expect(
		fixture(
			app(),
			"with organization runner access",
			"delivering to another path",
		).run(withRunners),
	).rejects.toThrow("webhook URL");
});

it("accepts a stored App registered before Checks access was requested, never a new one", async () => {
	const before = "registered before Checks access was requested";
	await expect(
		fixture(app(), before).run(verifyStoredGithubApp),
	).resolves.toBeUndefined();
	await expect(fixture(app(), before).run()).rejects.toThrow("does not match");
	await expect(
		fixture(app(), before).run((options) =>
			verifyStoredGithubApp({ ...options, newlyCreated: true }),
		),
	).rejects.toThrow("does not match");
	await expect(
		fixture(app()).run((options) =>
			verifyStoredGithubApp({ ...options, newlyCreated: true }),
		),
	).resolves.toBeUndefined();
	await expect(
		fixture(app(), "with write access to checks").run(verifyStoredGithubApp),
	).rejects.toThrow("does not match");
});

it("accepts read access to organization billing and plan only on stored Apps", async () => {
	const verifyLive = (
		level: string,
		verify = verifyStoredGithubApp,
		registered: Readonly<Record<string, string>> = app().permissions,
	) => {
		const permissions = {
			...registered,
			organization_administration: level,
			organization_plan: "read",
		};
		return verify({
			appId: 42,
			pem: privateKey,
			expectedOrigin: origin,
			expectedOwnerId: 123,
			now: () => 2_000_000,
			fetch: async (url) =>
				String(url).endsWith("/app")
					? Response.json({ ...app(), permissions })
					: Response.json({
							url: `${origin}/ci/github/webhooks`,
							content_type: "json",
							insecure_ssl: "0",
						}),
		});
	};
	await expect(verifyLive("read")).resolves.toBeUndefined();
	const { checks: _checks, ...beforeChecks } = app().permissions;
	await expect(
		verifyLive("read", verifyStoredGithubApp, beforeChecks),
	).resolves.toBeUndefined();
	await expect(verifyLive("write")).rejects.toThrow("does not match");
	await expect(
		verifyLive("read", (options) =>
			verifyConvertedGithubApp({ ...options, metadata: app() }),
		),
	).rejects.toThrow("does not match");
});

it("reports a verification request its pact world does not record", async () => {
	const world = pactWorlds().open(recorded(liveApp("as reviewed")));
	await expect(
		verifyConvertedGithubApp({
			appId: 42,
			pem: privateKey,
			metadata: app(),
			expectedOrigin: origin,
			expectedOwnerId: 123,
			now: () => 2_000_000,
			fetch: world.fetchImpl,
		}),
	).rejects.toThrow("GitHub App verification failed");
	expect(world.fidelityViolations()).toMatchObject([
		{ kind: "unmatched-path", method: "GET", path: "/app/hook/config" },
	]);
});
