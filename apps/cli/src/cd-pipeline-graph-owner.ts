import type { HoboCli } from "@hobo/commands";
import {
	type CdPipelineGraphContext,
	type CdPipelineGraphReader,
	checkPipelineGraph,
} from "@hobo/mcp";
import { z } from "zod";

const envelope = z.object({
	ok: z.boolean(),
	code: z.string(),
	data: z
		.object({ pipeline: z.unknown(), nodes: z.unknown() })
		.partial()
		.nullish(),
});

function isLocalOwner({ principal }: CdPipelineGraphContext): boolean {
	return principal.kind === "user" && principal.delegatedBy === undefined;
}

export function createOwnerPipelineGraphReader(
	cli: Pick<HoboCli, "run">,
	local: Readonly<{ cwd: string; tenant: string }>,
): CdPipelineGraphReader {
	return async (context) => {
		if (!isLocalOwner(context) || context.tenant !== local.tenant) return;
		const run = await cli.run(
			["cd", "--json", "pipeline", "graph", context.pipeline],
			{ cwd: local.cwd },
		);
		const result = envelope.parse(JSON.parse(run.stdout));
		if (result.code === "cd-not-found") return;
		const graph = checkPipelineGraph({
			pipeline: result.data?.pipeline,
			nodes: result.data?.nodes,
		});
		if (!result.ok || !graph.ok) throw new Error("No promotion graph");
		return graph.value;
	};
}
