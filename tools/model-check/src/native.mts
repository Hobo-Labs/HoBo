import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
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

export function measuredModel(
	args: readonly string[],
	cwd: string,
): string | undefined {
	const flags =
		args.length === 11
			? ["-workers", "1", "-fp", "0", "-lncheck", "final"]
			: ["-workers", "1"];
	const i = flags.length;
	if (
		args.length !== i + 5 ||
		flags.some((value, index) => args[index] !== value) ||
		args[i] !== "-metadir" ||
		args[i + 2] !== "-config"
	)
		return;
	const config = args[i + 3],
		source = args[i + 4];
	if (!config?.endsWith(".cfg") || !source?.endsWith(".tla")) return;
	const path = resolve(cwd, source),
		cfg = resolve(cwd, config);
	if (!existsSync(path) || !existsSync(cfg)) return;
	const key = modelDigest(readFileSync(path), readFileSync(cfg));
	const rows = readFileSync(
		new URL("./measured-models.tsv", import.meta.url),
		"utf8",
	).split("\n");
	return rows.find((row) => row.startsWith(`${key}\t`));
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
	if (!existsSync(command)) return;
	const row = measuredModel(args, cwd);
	if (!row) return;
	if (
		createHash("sha256").update(readFileSync(command)).digest("hex") !== digest
	)
		throw new Error("Unexpected tlc-rs 0.4.0 binary");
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
	if (!row || result.status !== 0) return result;
	const [, name, generated, distinct] = row.split("\t");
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
