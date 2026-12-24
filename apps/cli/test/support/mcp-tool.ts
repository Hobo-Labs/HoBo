import type { HoboCli } from "@hobo/commands";
import { createHoboMcpServer } from "@hobo/mcp";
import { z } from "zod";
import { handleMcpMessage, localOperatorAuth } from "../../src/mcp-stdio.js";

const ToolResult = z.object({
	isError: z.boolean(),
	content: z.tuple([z.object({ text: z.string() })]),
});

export async function callMcpTool(
	cli: HoboCli,
	cwd: string,
	[name, ...args]: readonly string[],
	env: NodeJS.ProcessEnv = {},
) {
	const response = await handleMcpMessage(
		createHoboMcpServer({ cli }),
		localOperatorAuth(env),
		JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: { cwd, args } },
		}),
	);
	const { isError, content } = ToolResult.parse(response?.result);
	return { isError, text: content[0].text };
}
