import { createHoboCli } from "@hobo/commands";
import type { HoboMcpServer } from "@hobo/mcp";
import {
	createHoboMcpServer,
	createSecretCaptureApp,
	restrictMonitoring,
} from "@hobo/mcp";
import { describe, expect, it, vi } from "vitest";
import type { JsonObject } from "../src/json.js";
import { currentProviderHost } from "../src/mcp-provider-host.js";
import {
	createMcpStdioSession,
	handleMcpMessage,
	localOperatorAuth,
	type McpStdioSession,
} from "../src/mcp-stdio.js";

const owner = localOperatorAuth({});

function harness() {
	const discover = vi.fn(async () => []);
	const session: McpStdioSession = {
		...createMcpStdioSession(
			createSecretCaptureApp({
				specs: [],
				connector: {
					status: vi.fn(),
					authorizeWriter: vi.fn(),
					store: vi.fn(),
					endWriterSession: vi.fn(),
				},
			}),
		),
		providerHost: { projectDir: process.cwd(), discover },
		request: vi.fn(async () => undefined),
	};
	const seen = vi.fn();
	const server = {
		...createHoboMcpServer({ cli: createHoboCli() }),
		async callTool(
			tool: string,
			input: Parameters<HoboMcpServer["callTool"]>[1],
		) {
			await Promise.resolve();
			seen(currentProviderHost(), input);
			return { ok: true, tool, code: "HOBO_OK", status: "ok", output: {} };
		},
	};
	const rpc = (
		method: string,
		params: JsonObject,
		auth = owner,
		context = session,
	) =>
		handleMcpMessage(
			server,
			auth,
			JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
			context,
		);
	const initialize = () =>
		rpc("initialize", { capabilities: { elicitation: { form: {} } } });
	const call = (
		name: string,
		args: JsonObject = {},
		auth = owner,
		context = session,
	) => rpc("tools/call", { name, arguments: args }, auth, context);
	return { initialize, call, seen, session, discover };
}

describe("MCP provider context", () => {
	it.each(["ci", "can-deploy"])(
		"binds only the calling owner's %s dispatch",
		async (name) => {
			const { initialize, call, seen } = harness();
			await initialize();
			await Promise.all([
				call(name, { args: name === "ci" ? ["up", "--hand-off"] : [] }),
				call("doctor"),
			]);
			expect(seen).toHaveBeenCalledTimes(2);
			expect(seen).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ args: expect.any(Array) }),
			);
			expect(seen).toHaveBeenCalledWith(undefined, {});
			expect(currentProviderHost()).toBeUndefined();
		},
	);

	it("requires both form negotiation and a request channel", async () => {
		const { initialize, call, session, seen } = harness();
		await call("can-deploy");
		await initialize();
		delete session.request;
		await call("can-deploy");
		expect(seen.mock.calls).toEqual([
			[undefined, {}],
			[undefined, {}],
		]);
	});

	it("excludes agent principals, delegated users and monitoring sessions", async () => {
		const { initialize, call, seen } = harness();
		await initialize();
		await call(
			"can-deploy",
			{},
			{ ...owner, principal: { kind: "agent", id: "worker" } },
		);
		await call(
			"can-deploy",
			{},
			{
				...owner,
				principal: {
					...owner.principal,
					delegatedBy: { kind: "user", id: "other-owner" },
				},
			},
		);
		await call(
			"can-deploy",
			{},
			restrictMonitoring(owner, {
				profile: "governance-observer",
				cwd: "/yard",
				camp: "prod",
				isCurrent: () => true,
			}),
		);
		expect(seen.mock.calls).toEqual(
			Array.from({ length: 3 }, () => [undefined, {}]),
		);
	});

	it("never registers host providers from tool arguments", async () => {
		const { initialize, call, seen, session, discover } = harness();
		await initialize();
		const { providerHost, ...unconfigured } = session;
		await call(
			"can-deploy",
			{
				providerHost: { projectDir: providerHost?.projectDir ?? "" },
				providers: ["github"],
				approved: true,
			},
			owner,
			unconfigured,
		);
		expect(seen).toHaveBeenCalledWith(undefined, {});
		expect(discover).not.toHaveBeenCalled();
	});
});
