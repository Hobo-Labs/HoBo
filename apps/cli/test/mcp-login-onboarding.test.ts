import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HOBO_AUTH_SESSION_ENTRY } from "../src/alchemy-auth-custody.js";
import { composeHoboMcp } from "../src/mcp-serve.js";
import { localOperatorAuth } from "../src/mcp-stdio.js";

let project: string;
let home: string;
beforeEach(async () => {
	project = await mkdtemp(join(tmpdir(), "hobo-mcp-login-"));
	home = join(project, "home");
	vi.stubEnv("XDG_CONFIG_HOME", project);
	vi.stubEnv("XDG_STATE_HOME", project);
	vi.stubEnv("HOBO_HOME", home);
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(project, { recursive: true, force: true });
});

it("sets up, resumes after a restart and revokes with only the owner's store", async () => {
	const port = createMemorySecretsPort();
	const signingSecret = "owner-store-signing-secret-at-least-32-chars";
	await port.put("HOBO_AUTH_SECRET", signingSecret);
	const login = async (connected: boolean, ...args: string[]) => {
		const mcp = composeHoboMcp({
			output: new PassThrough(),
			projectDir: project,
			remote: true,
			ownerSignIn: async () => ({
				kind: "owner",
				owner: {
					id: "infisical",
					chosen: true,
					missing: [],
					handOffSignIn: undefined,
					opened: {
						id: "infisical",
						port,
						reference: (name) => `owner://${name}`,
					},
					infisicalFolder: undefined,
					unopened: undefined,
					stage: async () => {
						throw new Error("unused");
					},
				},
			}),
		});
		try {
			if (connected) await mcp.sessions.establish(project, "cd");
			return JSON.stringify(
				await mcp.server.callTool(
					"login",
					{ args, cwd: project },
					localOperatorAuth({}),
				),
			);
		} finally {
			await mcp.close();
		}
	};

	expect(await login(false, "--setup")).toContain(
		"HOBO_AUTH_OWNER_STORE_REQUIRED",
	);
	expect(await login(true, "--resume")).toContain("HOBO_AUTH_PROFILE_MISSING");

	const setup = await login(true, "--setup", "--box", "box-1");
	expect(setup).toContain("alchemy-setup");
	const cookie = await port.access(HOBO_AUTH_SESSION_ENTRY);
	const held = cookie.status === "ok" ? (cookie.material ?? "") : "";
	expect(held).toContain("=");

	const resumed = await login(true, "--resume");
	expect(resumed).toContain('"resumed":true');

	const revoked = await login(true, "--revoke");
	expect(revoked).toContain('"revoked":true');
	expect(await port.access(HOBO_AUTH_SESSION_ENTRY)).toMatchObject({
		material: "signed-out",
	});
	expect(await login(true, "--resume")).toContain(
		"HOBO_AUTH_SESSION_COOKIE_MISSING",
	);

	const profile = await readFile(join(home, "profile.json"), "utf8");
	for (const text of [setup, resumed, revoked, profile]) {
		expect(text).not.toContain(held);
		expect(text).not.toContain(signingSecret);
	}
});
