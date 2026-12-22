#!/usr/bin/env node
import { enableCompileCache } from "node:module";

const { directory } = enableCompileCache(
	process.env.NODE_COMPILE_CACHE ?? "node_modules/.cache/node-compile-cache",
);
if (directory !== undefined) process.env.NODE_COMPILE_CACHE = directory;
await import("../lib/lint-run.mts");
