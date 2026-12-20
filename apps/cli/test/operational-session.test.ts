import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { InferenceUse, SessionRequest } from "@hobo/identity-core";
import { expect, it } from "vitest";
import {
	inferenceGrant,
	operationalSession,
} from "../src/operational-session.js";
import { createRelayOwnerSessions } from "../src/relay-owner-session.js";

it("gates effects, keeps help available and resumes through the default relay in the binary", () => {
	const home = mkdtempSync(join(tmpdir(), "hobo-session-"));
	try {
		const run = (ci: boolean, ...argv: string[]) =>
			spawnSync(
				process.execPath,
				[
					"--import",
					new URL("./support/verified-relay.mjs", import.meta.url).href,
					fileURLToPath(
						new URL("../dist/bin/hobo-launcher.js", import.meta.url),
					),
					...argv,
				],
				{
					cwd: home,
					env: {
						PATH: process.env.PATH,
						HOME: home,
						HOBO_HOME: home,
						CI: ci ? "true" : "false",
					},
					encoding: "utf8",
					timeout: 30000,
				},
			);
		expect(run(true, "ci", "--help").status).toBe(0);
		expect(run(true, "--help").status).toBe(0);
		expect(run(true, "login", "--help").status).toBe(0);
		expect(JSON.parse(run(true, "fleet", "status", "--json").stdout).code).toBe(
			"HOBO_SESSION_REQUIRED",
		);
		const denied = run(true, "new", "app", "--json");
		expect(denied.status).toBe(1);
		expect(JSON.parse(denied.stdout)).toMatchObject({
			code: "HOBO_SESSION_REQUIRED",
		});
		expect(denied.stderr).not.toContain("ABCD-EFGH");
		const signed = run(false, "new", "app", "--json");
		expect(signed.status, signed.stderr).toBe(0);
		expect(signed.stderr.match(/ABCD-EFGH/g)).toHaveLength(1);
		expect(signed.stdout).not.toContain("ABCD-EFGH");
		expect(JSON.parse(signed.stdout)).toMatchObject({ ok: true });
	} finally {
		rmSync(home, { force: true, recursive: true });
	}
}, 100000);

it("rechecks authorization, account and policy on every inference turn", async () => {
	const session: SessionRequest = {
		issuer: "issuer",
		audience: "cli",
		tenant: "t",
		owner: "o",
		actor: { kind: "user", id: "o" },
		project: "p",
		version: 1,
		relay: "https://hobo-ci.vercel.app",
		handle: "test",
		port: "inference",
		resource: "codex",
		verb: "run",
	};
	const use: InferenceUse = {
		adapter: "codex",
		version: "1",
		provider: "codex",
		account: "account",
		tenant: "t",
		owner: "o",
		host: "owner",
		mode: "interactive",
		custody: "owner",
		billing: "subscription",
		data: "private",
		forwarded: false,
	};
	let revoked = false;
	let approved = true;
	const grant = await inferenceGrant({
		session,
		use,
		authority: {
			verify: async () => ({
				...session,
				scope: [{ port: "inference", resource: "codex", verbs: ["run"] }],
				revoked,
				expiresAtMs: Date.now() + 5000,
			}),
		},
		review: async () => ({
			use,
			reviewer: "reviewer",
			sources: ["https://terms.example"],
			approved,
			reviewedAtMs: 1,
			reviewDueMs: Date.now() + 5000,
			revoked: false,
		}),
	});
	await grant.verify(use.account);
	await expect(grant.verify("switched")).rejects.toThrow();
	approved = false;
	await expect(grant.verify(use.account)).rejects.toThrow();
	approved = true;
	revoked = true;
	await expect(grant.verify(use.account)).rejects.toThrow();
});

it("denies an unconfigured relay and offers recovery outside the gated commands", async () => {
	const sessions = createRelayOwnerSessions({
		now: () => 0,
		sleep: async () => {},
		fetch: async () =>
			Response.json({ error: "not_configured" }, { status: 409 }),
	});
	try {
		expect(
			await operationalSession({
				argv: ["fleet", "status"],
				request: undefined,
				env: { HOBO_SESSION_MODE: "required" },
				sessions,
				present: async () => {
					throw new Error("Unexpected device approval");
				},
				fetch,
			}),
		).toBe("denied");
		const state = sessions.state();
		expect(state).toMatchObject({
			status: "failed",
			error: { code: "HOBO_RELAY_LOGIN_NOT_CONFIGURED" },
		});
		if (state.status !== "failed") throw new Error("Expected refusal");
		const guidance = state.error.remediation.join(" ");
		expect(guidance).toContain("relay administrator");
		expect(guidance).toContain("hobo login");
		expect(guidance).toContain("OIDC");
		expect(guidance).not.toContain("hobo ci");
	} finally {
		sessions.close();
	}
});

it.each([
	["expired_token", true, "relay", 2],
	["expired_token", false, "denied", 2],
	["access_denied", true, "denied", 1],
] as const)(
	"handles %s with subsequent approval %s",
	async (error, approve, expected, count) => {
		const codes: string[] = [];
		const sessions = createRelayOwnerSessions({
			now: () => 0,
			sleep: async () => {},
			fetch: async (url) => {
				if (String(url).endsWith("/device"))
					return Response.json({
						verification_uri: "https://github.com/login/device",
						user_code: `CODE-${codes.length}`,
						device_code: "D".repeat(52),
						expires_in: 600,
						interval: 1,
					});
				if (approve && codes.length === 2)
					return Response.json({
						session_token: "S".repeat(52),
						expires_in: 300,
					});
				return Response.json({ error }, { status: 400 });
			},
		});
		expect(
			await operationalSession({
				argv: ["fleet", "status"],
				request: undefined,
				env: { HOBO_SESSION_MODE: "required" },
				sessions,
				present: async ({ userCode }) => {
					codes.push(userCode);
				},
				fetch,
			}),
		).toBe(expected);
		expect(codes).toEqual(["CODE-0", "CODE-1"].slice(0, count));
		sessions.close();
	},
);
