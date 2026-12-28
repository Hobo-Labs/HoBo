import { type AuthContext, scopeAuthorizesCapability } from "../core/auth.js";
import { type CapabilityScope, MCP_TOOL_PORT } from "../core/tool-surface.js";
import {
	checkPipelineGraph,
	checkPipelineName,
	type ParsedPipelineName,
} from "./_generated/cue/mcp_cd/parse.js";
import type { PipelineGraph } from "./_generated/cue/mcp_cd/types.js";
import {
	type CdAgentContext,
	cdCaller,
	checked,
	refusal,
} from "./cd-capabilities.js";
import type { ToolCallInput, ToolCallResult } from "./server.js";

const MAX_GRAPH_BYTES = 1048576;

export type CdPipelineGraphContext = Pick<
	CdAgentContext,
	"tenant" | "subject" | "principal" | "now" | "signal"
> &
	Readonly<{ pipeline: string }>;

export type CdPipelineGraphReader = (
	context: CdPipelineGraphContext,
) => Promise<PipelineGraph | undefined>;

export function cdPipelineGraphCapability(pipeline: string): CapabilityScope {
	return {
		port: MCP_TOOL_PORT,
		resource: `cd:pipeline:${pipeline}`,
		verb: "graph",
	};
}

export const CD_ALL_PIPELINE_GRAPHS: CapabilityScope = Object.freeze({
	port: MCP_TOOL_PORT,
	resource: "cd:pipelines",
	verb: "graph",
});

export function requestsPipelineGraph(input: ToolCallInput): boolean {
	return (
		Array.isArray(input?.args) &&
		input.args[0] === "pipeline" &&
		input.args[1] === "graph"
	);
}

function requestedPipeline(
	input: ToolCallInput,
): ParsedPipelineName | undefined {
	const args = input.args ?? [];
	if (
		Object.keys(input).some((key) => key !== "args") ||
		args.length > 4 ||
		(args.length === 4 && args[3] !== "--json")
	)
		return;
	const name = checkPipelineName(args[2]);
	return name.ok ? name.value : undefined;
}

function describesOnly({ pipeline, nodes }: PipelineGraph, requested: string) {
	return (
		pipeline === requested &&
		nodes.every(({ name, holds, available }) =>
			[...holds, ...available].every(
				(entry) => entry.pipeline === requested && entry.node === name,
			),
		)
	);
}

export async function callPipelineGraph(
	read: CdPipelineGraphReader | undefined,
	input: ToolCallInput,
	auth: AuthContext,
	now: () => number,
	signal: AbortSignal,
): Promise<ToolCallResult> {
	try {
		const pipeline = requestedPipeline(input);
		const caller = cdCaller(auth);
		if (
			!read ||
			!pipeline ||
			!caller ||
			![cdPipelineGraphCapability(pipeline), CD_ALL_PIPELINE_GRAPHS].some(
				(capability) => scopeAuthorizesCapability(auth.scope, capability),
			)
		)
			return refusal(
				"MCP_SCOPE_DENIED",
				"Read the promotion graph of a pipeline this caller is granted.",
			);
		const found = await checked(signal, () =>
			read(Object.freeze({ ...caller, pipeline, now, signal })),
		);
		if (!found)
			return refusal(
				"NOT_FOUND",
				"No promotion graph is available for this pipeline.",
			);
		const graph = checkPipelineGraph(found);
		if (!graph.ok || !describesOnly(graph.value, pipeline))
			return refusal(
				"UNAVAILABLE",
				"The CD host returned no valid promotion graph.",
			);
		if (Buffer.byteLength(JSON.stringify(graph.value)) > MAX_GRAPH_BYTES)
			return refusal(
				"RESULT_TOO_LARGE",
				"This graph is too large for a tool result. Read it with hobo cd pipeline graph.",
			);
		return {
			ok: true,
			tool: "cd",
			status: "inspected",
			code: "INSPECTED",
			output: graph.value,
		};
	} catch {
		return signal.aborted
			? refusal("MCP_CANCELLED", "The promotion graph read was cancelled.")
			: refusal("UNAVAILABLE", "The CD host could not read the graph.");
	}
}
