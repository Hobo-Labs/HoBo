#!/usr/bin/env node
import { startHoboMcp } from "../mcp-start.js";

export * from "@hobo-labs/platform-sdk/providers/vercel";

void startHoboMcp(import.meta.url).then(
	(code) => {
		process.exitCode = code;
	},
	() => {
		console.error("hobo-mcp could not start the portable server.");
		process.exitCode = 1;
	},
);
