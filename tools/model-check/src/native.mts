import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ModelChecker, ModelCheckResult } from "./model-check.mts";

const digest =
	"b320cf6f806ccbdd82d4819b239f9146b7f7c7c8cda57da574699d2628cdd6e1";
export function modelDigest(source: Uint8Array, config: Uint8Array): string {
	return createHash("sha256")
		.update(source)
		.update("\0")
		.update(config)
		.digest("hex");
}

let rows: Map<string, string> | undefined;
let checked: string | undefined;

function measurements() {
	const table = new Map<string, string>();
	const data = readFileSync(
		new URL("./measured-models.tsv", import.meta.url),
		"utf8",
	);
	for (const row of data.trimEnd().split(/\r?\n/u)) {
		const key = row.split("\t", 1)[0];
		if (!key || !/^[0-9a-f]{64}$/u.test(key) || table.has(key))
			throw new Error("Invalid or duplicate model digest");
		table.set(key, row);
	}
	return table;
}

export function measuredModel(
	args: readonly string[],
	cwd: string,
): string | undefined {
	if (args[0] !== "-workers" || args[1] !== "1" || args.at(-3) !== "-config")
		return;
	if (args.length !== 5 && args.at(-5) !== "-metadir") return;
	if (args.length === 9 || args.length === 11) {
		if (args[2] !== "-fp" || args[3] !== "0") return;
		if (args.length === 11 && (args[4] !== "-lncheck" || args[5] !== "final"))
			return;
	} else if (args.length !== 5 && args.length !== 7) return;
	const config = args.at(-2),
		source = args.at(-1);
	if (!config?.endsWith(".cfg") || !source?.endsWith(".tla")) return;
	const path = resolve(cwd, source),
		cfg = resolve(cwd, config);
	if (!existsSync(path) || !existsSync(cfg)) return;
	const key = modelDigest(readFileSync(path), readFileSync(cfg));
	rows ??= measurements();
	const row = rows.get(key);
	if (!row) return;
	const fields = row.split("\t");
	if (fields[2] === "invariant")
		return fields[4] === String(args.length) ? row : undefined;
	if (args.length !== 9) return row;
}

export function nativeChecker(
	args: readonly string[],
	cwd: string,
): ModelChecker | undefined {
	if (process.platform !== "linux" || process.arch !== "x64") return;
	const command = join(
		process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
		"hobo",
		"verification",
		"tlc-rs-0.4.0",
	);
	const stat = statSync(command, { bigint: true, throwIfNoEntry: false });
	if (!stat) return;
	const row = measuredModel(args, cwd);
	if (!row) return;
	const version = [command, stat.dev, stat.ino, stat.size, stat.ctimeNs].join(
		":",
	);
	if (checked !== version) {
		if (
			createHash("sha256").update(readFileSync(command)).digest("hex") !==
			digest
		)
			throw new Error("Unexpected tlc-rs 0.4.0 binary");
		checked = version;
	}
	return {
		command,
		prefix: [],
		measured: row,
		dropped: new Set(),
		droppedWithValue: new Set(),
	};
}

export function verifiedResult(
	result: ModelCheckResult,
	row?: string,
): ModelCheckResult {
	if (!row) return result;
	const fields = row.split("\t");
	const [, name] = fields;
	if (fields[2] === "invariant") {
		const expected = fields[3];
		const violations = [
			...(result.stdout + "\n" + result.stderr).matchAll(
				/^Error: Invariant (\S+) is violated(?:\.| by the initial state:)$/gmu,
			),
		];
		if (
			!expected ||
			result.error ||
			result.signal !== null ||
			result.status !== 12 ||
			violations.length !== 1 ||
			violations[0]?.[1] !== expected
		)
			throw new Error(
				`Incomplete or unexpected tlc-rs counterexample for ${name}: expected ${expected}`,
			);
		return result;
	}
	if (result.status !== 0) return result;
	const [, , generated, distinct] = fields;
	if (
		!generated ||
		!distinct ||
		!result.stdout.includes(
			"Model checking completed. No error has been found.",
		) ||
		!result.stdout
			.split("\n")
			.includes(
				`${generated} states generated, ${distinct} distinct states found, 0 states left on queue.`,
			)
	) {
		throw new Error(`Incomplete or unexpected tlc-rs result for ${name}`);
	}
	return result;
}
