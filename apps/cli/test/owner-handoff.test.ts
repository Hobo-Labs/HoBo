import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { parseCliRequest } from "@hobo/commands/argv";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { expect, it, vi } from "vitest";
import { composeHoboMcp } from "../src/mcp-serve.js";
import { operationalSession } from "../src/operational-session.js";
import { completeOwnerHandoff } from "../src/owner-handoff.js";
import { createRelayOwnerSessions } from "../src/relay-owner-session.js";
import { supportsOwnerGuard } from "./support/owner-guard-support.js";

it.each(["ci", "cd"] as const)(
	"isolates first-time %s hand-off from relay sign-in and deployment",
	async (family) => {
		const cwd = await mkdtemp(join(tmpdir(), "hobo-bootstrap-"));
		const send = vi.fn(async () =>
			Response.json({ error: "not_configured" }, { status: 409 }),
		);
		const admit = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
			const argv = [family, ...args, "--cwd", cwd, "--json"];
			const parsed = parseCliRequest(argv);
			if ("result" in parsed) throw new Error(parsed.result.stderr);
			const sessions = createRelayOwnerSessions({
				fetch: send,
				now: Date.now,
				sleep: async () => {},
			});
			try {
				return await operationalSession({
					argv,
					request: parsed.request,
					sessions,
					env: { HOME: cwd, HOBO_SESSION_MODE: "required", ...env },
					present: async () => {},
					fetch: send,
				});
			} finally {
				sessions.close();
			}
		};
		const up = ["up", "--hand-off"];
		try {
			expect(await admit(up)).toBe("owner-handoff");
			expect(await admit(up, { CI: "true" })).toBe("denied");
			expect(await admit(up, { GITHUB_ACTIONS: "true" })).toBe("denied");
			expect(await admit(up, { HOBO_SESSION_MODE: "invalid" })).toBe("denied");
			expect(send).not.toHaveBeenCalled();
			expect(await admit(["up"])).toBe("denied");
			expect(await admit([...up, "--what-if"])).toBe("denied");
			expect(await admit(["deploy", "--hand-off"])).toBe("denied");
			expect(await admit([...up, "--relay", "https://relay.example"])).toBe(
				"denied",
			);
			expect(send).toHaveBeenCalledTimes(4);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	},
);

it.skipIf(!supportsOwnerGuard()).each(["ci", "cd"] as const)(
	"runs only the approved %s setup and keeps the selected store in the private session",
	async (family) => {
		const cwd = await mkdtemp(join(tmpdir(), "hobo-hand-off-"));
		vi.stubEnv("XDG_STATE_HOME", cwd);
		vi.stubEnv("XDG_CONFIG_HOME", cwd);
		const port = createMemorySecretsPort({ id: "fixture" });
		const mcp = composeHoboMcp({
			output: new PassThrough(),
			projectDir: cwd,
			remote: true,
			ephemeralOwner: true,
			ownerSignIn: async () => ({
				kind: "owner",
				owner: {
					id: "bitwarden",
					chosen: true,
					missing: [],
					handOffSignIn: undefined,
					opened: {
						id: "bitwarden",
						port,
						reference: (name) => `owner://${name}`,
					},
					infisicalFolder: undefined,
					unopened: undefined,
					stage: async () => {
						throw Error();
					},
				},
			}),
		});
		const calls = vi
			.spyOn(mcp.server, "callTool")
			.mockImplementation(async () => ({
				ok: true,
				tool: family,
				status: "deployed",
				code: "HOBO_OK",
				output: {
					ok: true,
					status: "deployed",
					code: "HOBO_OK",
					message: "Deployment completed.",
					data: { detail: "private detail" },
				},
			}));
		const signal = new AbortController().signal;
		const approve = { action: "accept", content: { approved: true } };
		try {
			const app = mcp.session.storeChoice;
			if (!app) throw new Error("Missing store choice");
			const choose = vi.spyOn(app, "callTool");
			await expect(
				completeOwnerHandoff(
					mcp,
					family,
					cwd,
					async () => ({ action: "decline" }),
					signal,
				),
			).rejects.toMatchObject({ code: "HOBO_OWNER_CONSENT_DECLINED" });
			expect(choose).not.toHaveBeenCalled();
			choose.mockResolvedValueOnce({
				content: [],
				structuredContent: { status: "established" },
			});
			await expect(
				completeOwnerHandoff(mcp, family, cwd, async () => approve, signal),
			).rejects.toMatchObject({ code: "HOBO_OWNER_SIGN_IN" });
			expect(calls).not.toHaveBeenCalled();
			vi.spyOn(mcp.sessions, "establish").mockResolvedValueOnce({
				status: "sign-in-needed",
				store: "Bitwarden",
				code: "HOBO_CI_BITWARDEN_API_KEY_REJECTED",
			});
			const form = vi
				.fn()
				.mockResolvedValueOnce(approve)
				.mockResolvedValueOnce({
					action: "accept",
					content: { store: "bitwarden" },
				})
				.mockResolvedValueOnce({
					action: "accept",
					content: { BWS_SERVER: "us" },
				})
				.mockResolvedValueOnce({ action: "accept", content: {} })
				.mockResolvedValueOnce({
					action: "accept",
					content: { BWS_SERVER: "eu" },
				});
			const result = await completeOwnerHandoff(mcp, family, cwd, form, signal);
			expect(result).toMatchObject({ ok: true, code: "HOBO_OK" });
			expect(form.mock.calls[3]?.[1]).toMatchObject({ retry: true });
			expect(form.mock.calls[4]?.[1]).toMatchObject({ canGoBack: true });
			const settings = await mcp.owner.storeSettingsFor?.(family, cwd).read();
			expect(settings).toMatchObject({ BWS_SERVER: "eu" });
			expect(JSON.stringify(result)).not.toContain("private detail");
			expect(calls).toHaveBeenCalledOnce();
			expect(calls.mock.calls[0]?.slice(0, 2)).toEqual([
				family,
				{ cwd, args: ["up", "--hand-off"] },
			]);
			expect(mcp.sessions.status(cwd, family).established).toBe(true);
			calls.mockResolvedValueOnce({
				ok: false,
				tool: family,
				status: "error",
				code: "MCP_SCOPE_DENIED",
				output: { message: "private detail" },
			});
			await expect(
				completeOwnerHandoff(mcp, family, cwd, async () => approve, signal),
			).rejects.toMatchObject({
				result: {
					ok: false,
					code: "MCP_SCOPE_DENIED",
					action: "authorization-required",
				},
			});
			expect(calls).toHaveBeenCalledTimes(2);
		} finally {
			await mcp.close();
			vi.unstubAllEnvs();
			await rm(cwd, { recursive: true, force: true });
		}
	},
);
