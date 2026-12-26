import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOciCalls } from "../../src/sandbox/oci-runtime.js";

const RUNTIME = `#!/bin/sh
printf '%s\\0' "$@" > "$(dirname "$0")/argv"
previous=
for argument in "$@"; do
  case "$previous" in --pid-file) printf '4242\\n' > "$argument";; esac
  case "$argument" in --pid-file=*) printf '4242\\n' > "\${argument#--pid-file=}";; esac
  previous=$argument
done
`;

type Kind = "switch" | "value";
type OptionTable = Readonly<Record<string, Kind>>;
type OptionValues = Record<string, string | true>;
type ParsedOptions = Readonly<{
	options: OptionValues;
	rest: readonly string[];
}>;
type Parsed = Readonly<{
	root: string | true | undefined;
	command: string;
	options: OptionValues;
	id: string | undefined;
}>;

const GLOBAL = { "--root": "value" } satisfies OptionTable;
const COMMANDS = new Map<string, OptionTable>([
	["delete", { "--force": "switch" }],
	["run", { "--detach": "switch", "--bundle": "value", "--pid-file": "value" }],
	["exec", { "--process": "value", "--internal-pid-file": "value" }],
]);

function parseOptions(
	args: readonly string[],
	known: OptionTable,
): ParsedOptions {
	const options: OptionValues = {};
	for (let index = 0; index < args.length; index++) {
		const argument = args[index] ?? "";
		if (argument === "--") return { options, rest: args.slice(index + 1) };
		if (!argument.startsWith("-") || argument === "-")
			return { options, rest: args.slice(index) };
		const equals = argument.indexOf("=");
		const name = equals < 0 ? argument : argument.slice(0, equals);
		const kind = known[name];
		if (kind === undefined) throw new Error(`unexpected argument ${argument}`);
		if (kind === "switch") options[name] = true;
		else if (equals >= 0) options[name] = argument.slice(equals + 1);
		else {
			const value = args[++index];
			if (value === undefined || value.startsWith("-"))
				throw new Error(`a value is required for ${name}`);
			options[name] = value;
		}
	}
	return { options, rest: [] };
}

function parseRuntimeArgv(argv: readonly string[]): Parsed {
	const global = parseOptions(argv, GLOBAL);
	const [command = "", ...rest] = global.rest;
	const known = COMMANDS.get(command);
	if (known === undefined) throw new Error(`unknown command ${command}`);
	const local = parseOptions(rest, known);
	if (local.rest.length !== 1)
		throw new Error(`expected one container id: ${JSON.stringify(local.rest)}`);
	return {
		root: global.options["--root"],
		command,
		options: local.options,
		id: local.rest[0],
	};
}

const RUNNING = `#!${process.execPath}
const { spawn } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const [command, ...rest] = process.argv.slice(2).filter((word) => !word.startsWith("--root="));
const value = (name) => rest.find((word) => word.startsWith(name + "="))?.slice(name.length + 1);
if (command === "kill") {
  process.kill(-Number(value("--pgid")), rest.at(-1));
} else {
  const [file, ...args] = JSON.parse(readFileSync(value("--process"), "utf8")).args;
  const child = spawn(file, args, { detached: true, stdio: "inherit" });
  writeFileSync(value("--internal-pid-file") ?? value("--pid-file"), String(child.pid));
  child.on("exit", (code, signal) => process.exit(code ?? (signal === "SIGKILL" ? 137 : 143)));
}
`;

const operand = fc
	.oneof(
		fc.string(),
		fc.string().map((value) => `-${value}`),
		fc.string().map((value) => `--${value}`),
	)
	.filter((value) => !value.includes("\0"));

describe("createOciCalls", () => {
	let directory: string;
	let binary: string;
	beforeAll(() => {
		directory = mkdtempSync(join(tmpdir(), "hobo-oci-runtime-test-"));
		binary = join(directory, "runtime");
		writeFileSync(binary, RUNTIME);
		chmodSync(binary, 0o755);
	});
	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	const received = (): Parsed =>
		parseRuntimeArgv(
			readFileSync(join(directory, "argv"), "utf8").split("\0").slice(0, -1),
		);

	it("hands the state root, process file and container id to the runtime as one value each", async () => {
		await fc.assert(
			fc.asyncProperty(
				operand,
				operand,
				operand,
				async (stateRoot, id, processFile) => {
					const calls = createOciCalls({
						binary,
						flavor: "runsc",
						stateRoot,
						globalFlags: [],
					});
					const code = await calls.exec(id, processFile, {
						signal: new AbortController().signal,
						onOutput: () => undefined,
					});
					expect(code).toBe(0);
					expect(received()).toEqual({
						root: stateRoot,
						command: "exec",
						options: {
							"--process": processFile,
							"--internal-pid-file": `${processFile}.pid`,
						},
						id,
					});
					await calls.remove(id);
					expect(received()).toEqual({
						root: stateRoot,
						command: "delete",
						options: { "--force": true },
						id,
					});
				},
			),
			{ numRuns: 40 },
		);
	});

	it("starts a container whose id starts with a hyphen", async () => {
		await fc.assert(
			fc.asyncProperty(operand, async (id) => {
				const bundle = mkdtempSync(join(directory, "bundle-"));
				const calls = createOciCalls({
					binary,
					flavor: "runsc",
					stateRoot: "state",
					globalFlags: [],
				});
				expect(await calls.start(id, bundle)).toBe(4242);
				expect(received()).toEqual({
					root: "state",
					command: "run",
					options: {
						"--detach": true,
						"--bundle": bundle,
						"--pid-file": `${bundle}/init.pid`,
					},
					id,
				});
			}),
			{ numRuns: 15 },
		);
	});
});

describe.each(["runsc", "oci"] as const)("a running %s exec", (flavor) => {
	let directory: string;
	let output: string;
	const groups = new Set<number>();
	beforeAll(() => {
		directory = mkdtempSync(join(tmpdir(), "hobo-oci-exec-test-"));
		writeFileSync(join(directory, "runtime"), RUNNING);
		chmodSync(join(directory, "runtime"), 0o755);
	});
	afterAll(() => {
		for (const group of groups) {
			if (group < 2) continue;
			try {
				process.kill(-group, "SIGKILL");
			} catch {}
		}
		rmSync(directory, { recursive: true, force: true });
	});

	const exec = (script: string, stop?: AbortController): Promise<number> => {
		output = "";
		const processFile = join(directory, `exec-${flavor}.json`);
		writeFileSync(
			processFile,
			JSON.stringify({ args: ["sh", "-c", `echo "group $$"; ${script}`] }),
		);
		return createOciCalls({
			binary: join(directory, "runtime"),
			flavor,
			stateRoot: "state",
			globalFlags: [],
		}).exec("sandbox", processFile, {
			signal: stop?.signal ?? new AbortController().signal,
			onOutput(chunk) {
				output += Buffer.from(chunk).toString("utf8");
				const group = Number(/group (\d+)/u.exec(output)?.[1]);
				if (group > 1) groups.add(group);
				if (output.includes("ready")) stop?.abort();
			},
		});
	};
	const alive = (pid: number): boolean => {
		try {
			return process.kill(pid, 0);
		} catch {
			return false;
		}
	};

	it("answers when its command ends, though a background process keeps the output open", async () => {
		expect(await exec("sleep 60 & echo last; exit 3")).toBe(3);
		expect(output).toContain("last");
	}, 20_000);

	it("stops its command and answers when aborted", async () => {
		const code = await exec(
			"echo ready; sleep 60 & wait",
			new AbortController(),
		);
		expect(code).toBe(143);
		expect(alive(Number(/group (\d+)/u.exec(output)?.[1]))).toBe(false);
	}, 20_000);

	it("kills a command that ignores the first signal", async () => {
		const code = await exec(
			"trap '' TERM; echo ready; while :; do sleep 1; done",
			new AbortController(),
		);
		expect(code).toBe(137);
	}, 20_000);
});
