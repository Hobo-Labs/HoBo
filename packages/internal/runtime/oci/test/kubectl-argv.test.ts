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
import { createProcessKubectlTransport } from "../src/kubectl-transport.js";

const KUBECTL = `#!/bin/sh
printf '%s\\0' "$@" > "$(dirname "$0")/$1.argv"
case "$1" in
  rollout) exit 1;;
  get) printf '10.0.0.1'; exit 0;;
esac
exit 0
`;

const VALUE_FLAGS = new Map([
	["--namespace", "--namespace"],
	["-n", "--namespace"],
	["--output", "--output"],
	["-o", "--output"],
	["--timeout", "--timeout"],
]);

type Parsed = Readonly<{
	flags: ReadonlyMap<string, string>;
	positionals: readonly string[];
}>;

function parsePflag(argv: readonly string[]): Parsed {
	const flags = new Map<string, string>();
	const positionals: string[] = [];
	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index] ?? "";
		if (argument === "--") {
			positionals.push(...argv.slice(index + 1));
			break;
		}
		if (!argument.startsWith("-") || argument === "-") {
			positionals.push(argument);
			continue;
		}
		const equals = argument.indexOf("=");
		const written = equals < 0 ? argument : argument.slice(0, equals);
		const name = VALUE_FLAGS.get(written);
		if (name === undefined) throw new Error(`unknown flag: ${written}`);
		if (equals >= 0) flags.set(name, argument.slice(equals + 1));
		else {
			const value = argv[++index];
			if (value === undefined)
				throw new Error(`flag needs an argument: ${name}`);
			flags.set(name, value);
		}
	}
	return { flags, positionals };
}

const value = fc
	.oneof(
		fc.string(),
		fc.string().map((text) => `-${text}`),
		fc.string().map((text) => `--${text}`),
	)
	.filter((text) => !text.includes("\0"));

describe("kubectl argv", () => {
	let directory: string;
	let kubectlBin: string;
	beforeAll(() => {
		directory = mkdtempSync(join(tmpdir(), "hobo-kubectl-argv-"));
		kubectlBin = join(directory, "kubectl");
		writeFileSync(kubectlBin, KUBECTL);
		chmodSync(kubectlBin, 0o755);
	});
	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	const received = (command: string): Parsed =>
		parsePflag(
			readFileSync(join(directory, `${command}.argv`), "utf8")
				.split("\0")
				.slice(0, -1),
		);
	const transport = () => createProcessKubectlTransport({ kubectlBin });

	it("looks a namespace up by its exact name", async () => {
		await fc.assert(
			fc.asyncProperty(value, async (namespace) => {
				await transport().handle({
					method: "POST",
					path: "/kubectl/namespace/ensure",
					body: { namespace },
				});
				const get = received("get");
				expect(get.positionals).toEqual(["get", "namespace", namespace]);
				expect(get.flags.get("--output")).toBe("name");
			}),
			{ numRuns: 50 },
		);
	});

	it("polls the endpoints of the named deployment in its namespace", async () => {
		await fc.assert(
			fc.asyncProperty(value, value, async (namespace, name) => {
				await transport().handle({
					method: "POST",
					path: "/kubectl/rollout-status",
					body: { namespace, name, timeoutMs: 1000 },
				});
				const get = received("get");
				expect(get.positionals).toEqual(["get", "endpoints", name]);
				expect(get.flags.get("--namespace")).toBe(namespace);
				expect(get.flags.get("--output")).toBe(
					"jsonpath={.subsets[*].addresses[*].ip}",
				);
			}),
			{ numRuns: 50 },
		);
	});
});
