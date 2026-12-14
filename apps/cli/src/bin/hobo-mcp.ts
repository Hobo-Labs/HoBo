#!/usr/bin/env node
import "@hobo-labs/platform-sdk/storage/sqlite/install";
import { launchHoboMcp } from "@hobo/mcp/launch";

process.exitCode = await launchHoboMcp(
	import.meta.url,
	() => import("../mcp-serve.js"),
);
