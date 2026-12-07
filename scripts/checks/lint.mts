#!/usr/bin/env node
import { enableCompileCache } from "node:module";

enableCompileCache();
await import("../lib/lint-run.mts");
