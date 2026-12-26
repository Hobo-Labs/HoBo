#!/usr/bin/env node
import { registerHooks } from "node:module";

const LAUNCHER_MODULE = /^@hobo\/mcp\/(handshake|launch)$/u;
const runsFromSource = import.meta.url.endsWith(".ts");

if (runsFromSource) {
	const mcpSource = new URL("../../../mcp/src/", import.meta.url).href;
	registerHooks({
		resolve: (specifier, context, nextResolve) =>
			nextResolve(
				specifier.replace(LAUNCHER_MODULE, `${mcpSource}$1.ts`),
				context,
			),
	});
}

const { startHoboMcp } = await import("../mcp-start.js");
process.exitCode = await startHoboMcp(import.meta.url);
