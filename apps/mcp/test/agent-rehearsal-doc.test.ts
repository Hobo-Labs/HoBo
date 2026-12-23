import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { expect, it } from "vitest";
import { createHoboMcpServer, restrictMonitoring } from "../src/index.js";

it("runs the documented grant rehearsal against the current server", async () => {
	const page = readFileSync(
		new URL("../../../docs/ci/agent-rehearsal.md", import.meta.url),
		"utf8",
	);
	const script = /<<'JS'\n([\s\S]*?)\nJS\n/.exec(page)?.[1] ?? "";
	expect(script).toContain("createHoboMcpServer");
	const printed: string[] = [];
	const run = runInThisContext(
		`(async (assert, createHash, createHoboMcpServer, restrictMonitoring, console) => {
${script.replace(/^import .*$/gm, "")}
})`,
	);
	await run(assert, createHash, createHoboMcpServer, restrictMonitoring, {
		log: (line: string) => printed.push(line),
	});
	expect(printed.at(-1)).toBe("Released both grants");
});
