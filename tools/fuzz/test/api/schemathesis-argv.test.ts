import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import fc from "fast-check";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { runSchemathesis } from "../../src/schemathesis.js";

const CLICK_PARSER = `
const valueOptions = new Set(["url", "checks"]);
const options = {};
const operands = [];
for (let index = 0; index < argv.length; index += 1) {
	const arg = argv[index];
	if (arg === "--") { operands.push(...argv.slice(index + 1)); break; }
	if (arg.startsWith("--")) {
		const [name, ...rest] = arg.slice(2).split("=");
		if (!valueOptions.has(name)) { process.stderr.write("No such option: --" + name); process.exit(2); }
		options[name] = rest.length > 0 ? rest.join("=") : argv[++index];
		continue;
	}
	if (arg.startsWith("-") && arg.length > 1) { process.stderr.write("No such option: " + arg); process.exit(2); }
	operands.push(arg);
}
`;

let binDir = "";
let log = "";

beforeAll(() => {
	binDir = mkdtempSync(join(tmpdir(), "hobo-fuzz-schemathesis-"));
	log = join(binDir, "parsed.jsonl");
	writeFileSync(
		join(binDir, "schemathesis"),
		[
			"#!/usr/bin/env node",
			"const argv = process.argv.slice(2);",
			'if (argv[0] === "--version") process.exit(0);',
			'if (argv.shift() !== "run") process.exit(2);',
			CLICK_PARSER,
			`require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({ options, operands }) + "\\n");`,
		].join("\n"),
		{ mode: 0o755 },
	);
	vi.stubEnv("PATH", `${binDir}:${dirname(process.execPath)}`);
});

afterEach(() => {
	rmSync(log, { force: true });
});

afterAll(() => {
	vi.unstubAllEnvs();
	rmSync(binDir, { recursive: true, force: true });
});

const argvValue = fc
	.oneof(
		fc.string({ minLength: 1 }),
		fc.string().map((value) => `-${value}`),
		fc.string().map((value) => `--${value}`),
	)
	.filter(
		(value) =>
			!value.includes("\0") &&
			!/azure|amazonaws|googleapis|openai|anthropic/i.test(value),
	);

function recordedRun(): {
	options: Record<string, string>;
	operands: string[];
} {
	return JSON.parse(readFileSync(log, "utf8").trim());
}

describe("schemathesis argv", () => {
	it("hands schemathesis the URL as the --url value and the spec as the only operand", () => {
		fc.assert(
			fc.property(
				argvValue,
				fc.option(argvValue, { nil: undefined }),
				(url, spec) => {
					rmSync(log, { force: true });
					const run = runSchemathesis(
						spec === undefined ? { url } : { url, spec },
					);
					expect(run.status).toBe(0);
					expect(recordedRun()).toEqual({
						options: { url, checks: "all" },
						operands: [spec ?? `${url.replace(/\/$/, "")}/v1/openapi.json`],
					});
				},
			),
			{ numRuns: 30 },
		);
	}, 60_000);
});
