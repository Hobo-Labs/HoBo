import { createHoboCli } from "@hobo/commands";
import { describe, expect, it, vi } from "vitest";
import pact from "../contracts/pacts/mcp-cd-review.pact.json" with {
	type: "json",
};
import {
	type AuthContext,
	CD_ALL_PIPELINE_GRAPHS,
	type CdPipelineGraphReader,
	capabilityForTool,
	cdAgentCapability,
	cdPipelineGraphCapability,
	checkPipelineGraph,
	createHoboMcpServer,
	type ToolCallInput,
} from "../src/index.js";

const interactions = pact.interactions.filter(
	({ request }) => request.input.args[0] === "pipeline",
);
const recorded = checkPipelineGraph(interactions[0]?.response.body.output);
if (!recorded.ok) throw new Error("The pact records no valid promotion graph");
const graph = recorded.value;
const read = { args: ["pipeline", "graph", "checkout", "--json"] };

function caller(
	...grants: ReturnType<typeof capabilityForTool>[]
): AuthContext {
	return {
		subject: "graph-agent",
		tenant: "acme",
		principal: {
			kind: "agent",
			id: "graph-agent",
			delegatedBy: { kind: "user", id: "operator" },
		},
		scope: grants.map(({ port, resource, verb }) => ({
			port,
			resource,
			verbs: [verb],
		})),
	};
}
const granted = caller(
	capabilityForTool("cd"),
	cdPipelineGraphCapability("checkout"),
);

function fixture(
	reader: CdPipelineGraphReader | undefined = async () => graph,
) {
	const cli = createHoboCli({ commands: {} });
	const run = vi.fn(cli.run);
	const cdPipelineGraph = vi.fn(reader);
	const server = createHoboMcpServer({
		cli: { ...cli, run },
		cdPipelineGraph,
		clock: () => 200,
	});
	return { server, run, cdPipelineGraph };
}

describe("CD promotion graph reads", () => {
	it("replays the recorded graph read and scope denial with one audit decision each", async () => {
		const { server, run, cdPipelineGraph } = fixture();
		expect(interactions).toHaveLength(2);
		for (const { request, response } of interactions) {
			const result = await server.callTool(
				request.tool,
				request.input,
				granted,
			);
			expect(result).toMatchObject({
				...response.body,
				status: response.status,
			});
		}
		expect(server.getAuditEvents().map((e) => e.data.effect)).toEqual([
			"allow",
			"deny",
		]);
		expect(cdPipelineGraph).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				tenant: "acme",
				subject: "graph-agent",
				principal: granted.principal,
				pipeline: "checkout",
			}),
		);
		expect(run).not.toHaveBeenCalled();
	});

	it("denies a caller without both the tool grant and a graph grant before reading", async () => {
		const { server, cdPipelineGraph } = fixture();
		for (const auth of [
			caller(),
			caller(capabilityForTool("cd")),
			caller(cdPipelineGraphCapability("checkout")),
			caller(capabilityForTool("cd"), cdPipelineGraphCapability("payments")),
			caller(
				capabilityForTool("cd"),
				cdAgentCapability("checkout", "prod", "inspect-source"),
			),
			{ ...granted, principal: { kind: "system", id: "host" } },
		])
			expect(await server.callTool("cd", read, auth)).toMatchObject({
				ok: false,
				code: "MCP_SCOPE_DENIED",
			});
		expect(cdPipelineGraph).not.toHaveBeenCalled();
		const all = caller(capabilityForTool("cd"), CD_ALL_PIPELINE_GRAPHS);
		expect((await server.callTool("cd", read, all)).output).toEqual(graph);
	});

	it("denies arguments the read does not define and every other pipeline subcommand", async () => {
		const { server, run, cdPipelineGraph } = fixture();
		const inputs: ToolCallInput[] = [
			{ ...read, camp: "prod" },
			{ ...read, cwd: "/tmp" },
			{ args: ["pipeline", "graph"] },
			{ args: ["pipeline", "graph", "Checkout"] },
			{ args: ["pipeline", "graph", "checkout", "--simulate"] },
			{ args: [...read.args, "--json"] },
			{ args: ["pipeline", "apply", "checkout"] },
			{ args: ["pipeline", "show", "checkout"] },
		];
		for (const input of inputs)
			expect(await server.callTool("cd", input, granted)).toMatchObject({
				ok: false,
				code: "MCP_SCOPE_DENIED",
			});
		expect(cdPipelineGraph).not.toHaveBeenCalled();
		expect(run).not.toHaveBeenCalled();
	});

	it("refuses an absent, foreign, undeclared or oversized graph and a failed or cancelled read", async () => {
		const [node] = graph.nodes;
		if (!node) throw new Error("The pact records no pipeline node");
		const cases: [CdPipelineGraphReader, string][] = [
			[async () => undefined, "NOT_FOUND"],
			[async () => ({ ...graph, pipeline: "payments" }), "UNAVAILABLE"],
			[
				async () => ({ ...graph, credential: "synthetic" }) as typeof graph,
				"UNAVAILABLE",
			],
			[
				async () => ({
					...graph,
					nodes: [{ ...node, fromSources: ["x".repeat(1048576)] }],
				}),
				"RESULT_TOO_LARGE",
			],
			...[
				{ pipeline: "payments", node: node.name },
				{ pipeline: "checkout", node: "another-node" },
			].flatMap((origin): [CdPipelineGraphReader, string][] => {
				const entry = { ...origin, buildId: "synthetic" };
				return [
					{ holds: [{ ...entry, heldAtMs: 1 }] },
					{ available: [entry] },
				].map((foreign) => [
					async () => ({ ...graph, nodes: [{ ...node, ...foreign }] }),
					"UNAVAILABLE",
				]);
			}),
			[() => Promise.reject(new Error("private-path")), "UNAVAILABLE"],
		];
		for (const [reader, code] of cases) {
			const { server } = fixture(reader);
			const result = await server.callTool("cd", read, granted);
			expect(result).toMatchObject({ ok: false, code, output: null });
			expect(JSON.stringify(result)).not.toMatch(/private-path|synthetic/u);
			expect(server.getAuditEvents().at(-1)?.data).toMatchObject({
				effect: "deny",
				reason: code,
			});
		}
		const abort = new AbortController();
		const { server } = fixture(() => {
			abort.abort();
			return new Promise(() => {});
		});
		expect(
			await server.callTool("cd", read, granted, { signal: abort.signal }),
		).toMatchObject({ ok: false, code: "MCP_CANCELLED" });
	});
});
