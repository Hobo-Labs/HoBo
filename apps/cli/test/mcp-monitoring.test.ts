import { PassThrough } from "node:stream";
import { createHoboCli } from "@hobo/commands";
import {
	capabilityForTool,
	createHoboMcpServer,
	type ObservationProjection,
	restrictMonitoring,
} from "@hobo/mcp";
import { parseObservationPage } from "@hobo/mcp/observations";
import { expect, it, vi } from "vitest";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonObject,
} from "../src/json.js";
import {
	handleMcpMessage,
	handleMonitoringPost,
	localOperatorAuth,
	serveMcpStdio,
} from "../src/mcp-stdio.js";

function setup() {
	const operator = localOperatorAuth({});
	const source = "governance-drift";
	const capability = capabilityForTool(source);
	const isCurrent = vi.fn(() => true);
	const auth = restrictMonitoring(
		{
			...operator,
			scope: [...operator.scope, { ...capability, verbs: [capability.verb] }],
		},
		{ profile: "governance-observer", cwd: "/yard", camp: "prod", isCurrent },
	);
	const read = vi.fn<ObservationProjection>(async () => ({
		rows: [],
		more: false,
	}));
	const server = createHoboMcpServer({
		cli: createHoboCli(),
		projections: { [source]: read },
	});
	const rpc = (method: string, params: JsonObject = {}) =>
		JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
	const call = (method: string, params: JsonObject = {}) =>
		handleMcpMessage(server, auth, rpc(method, params));
	const post = (
		value = rpc("tools/call", { name: source }),
		origin = "https://relay.invalid",
	) =>
		new Request("https://relay.invalid/mcp", {
			method: "POST",
			body: value,
			headers: { "Content-Type": "application/json", origin },
		});
	return { auth, server, call, source, isCurrent, read, rpc, post };
}
it("shows only authorized tools and typed read resources and rejects mixed input before dispatch", async () => {
	const { call, source, isCurrent, read } = setup();
	expect((await call("tools/list"))?.result).toEqual({
		tools: [
			expect.objectContaining({
				name: "cd",
				annotations: expect.objectContaining({ readOnlyHint: true }),
			}),
			expect.objectContaining({
				name: source,
				title: "Governance drift",
				annotations: expect.objectContaining({ readOnlyHint: true }),
			}),
		],
	});
	const uri = "hobo://monitoring/governance-drift";
	expect((await call("resources/list"))?.result).toEqual({
		resources: expect.arrayContaining([expect.objectContaining({ uri })]),
	});
	expect((await call("resources/read", { uri }))?.result).toMatchObject({
		contents: [{ uri, mimeType: "application/json" }],
	});
	for (const input of [
		null,
		{ args: [false] },
		{ unknown: true },
		{ cwd: 0 },
	]) {
		expect(
			(await call("tools/call", { name: source, arguments: input }))?.error
				?.code,
		).toBe(-32602);
	}
	expect(read).toHaveBeenCalledOnce();
	isCurrent.mockReturnValue(false);
	expect((await call("tools/list"))?.result).toEqual({ tools: [] });
	expect((await call("resources/read", { uri }))?.error?.code).toBe(-32002);
});
it("requires a restricted authenticated HTTP context and rejects cross-origin and oversized requests", async () => {
	const { auth, server, rpc, source, post } = setup();
	const body = rpc("tools/call", { name: source });
	const verify = async () => auth;
	expect(
		(
			await handleMonitoringPost(post(), server, async () =>
				localOperatorAuth({}),
			)
		).status,
	).toBe(401);
	expect(
		(
			await handleMonitoringPost(
				post(body, "https://other.invalid"),
				server,
				verify,
			)
		).status,
	).toBe(403);
	expect(
		(await handleMonitoringPost(post("a".repeat(32769)), server, verify))
			.status,
	).toBe(413);
	const response = await handleMonitoringPost(post(), server, verify);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toMatchObject({ result: { isError: false } });
});
it("withdraws cancelled stdio queries", async () => {
	const { server, auth, source, rpc } = setup();
	const input = new PassThrough();
	const output = new PassThrough();
	const serving = serveMcpStdio({ server, auth, input, output });
	input.end(
		[
			rpc("tools/call", { name: source }),
			JSON.stringify({
				jsonrpc: "2.0",
				method: "notifications/cancelled",
				params: { requestId: 1 },
			}),
			"",
		].join("\n"),
	);
	await serving;
	expect(output.readableLength).toBe(0);
});

it("returns the same drift evidence and revocation refusal over stdio and HTTP", async () => {
	const { auth, server, read, source, isCurrent, post, rpc } = setup();
	const row = {
		seq: 1,
		observedAtMs: 1000,
		state: "unhealthy",
		evidence: "b".repeat(64),
	} as const;
	read.mockResolvedValue({ rows: [row], more: false });
	const body = rpc("tools/call", { name: source });
	async function compare() {
		const input = new PassThrough();
		const output = new PassThrough();
		const serving = serveMcpStdio({ server, auth, input, output });
		input.end(`${body}\n`);
		await serving;
		const stdio = parseJsonObject(String(output.read()));
		const http = await handleMonitoringPost(
			post(body),
			server,
			async () => auth,
		);
		expect(http.status).toBe(200);
		expect(await http.json()).toEqual(stdio);
		return stdio.result;
	}
	const granted = await compare();
	expect(granted).toMatchObject({ isError: false });
	if (
		!isJsonObject(granted) ||
		!Array.isArray(granted.content) ||
		!isJsonObject(granted.content[0]) ||
		!isJsonString(granted.content[0].text)
	)
		throw Error("Missing observation page");
	expect(
		parseObservationPage(parseJsonObject(granted.content[0].text)),
	).toMatchObject({ source, rows: [row], complete: true });
	expect(read).toHaveBeenCalledTimes(2);
	isCurrent.mockReturnValue(false);
	expect(await compare()).toEqual({
		isError: true,
		content: [
			{ type: "text", text: JSON.stringify({ code: "MCP_SCOPE_DENIED" }) },
		],
	});
	expect(read).toHaveBeenCalledTimes(2);
});
