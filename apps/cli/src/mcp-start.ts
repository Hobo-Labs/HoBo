import {
	HOBO_MCP_HANDSHAKE,
	OPENSESAME_CREDENTIALS,
} from "@hobo/mcp/handshake";
import { launchHoboMcp } from "@hobo/mcp/launch";

async function loadServer() {
	await import("@hobo-labs/platform-sdk/storage/sqlite/install");
	return import("./mcp-serve.js");
}

export async function startHoboMcp(entryUrl: string): Promise<number> {
	if (process.env[HOBO_MCP_HANDSHAKE] === OPENSESAME_CREDENTIALS)
		return (await loadServer()).runHoboMcp();
	return launchHoboMcp(entryUrl, loadServer);
}
