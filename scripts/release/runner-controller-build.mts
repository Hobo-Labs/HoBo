#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(import.meta.dirname, "..", "..");
const PACKAGE = "packages/internal/providers/ci/gh-actions";
export const DIGEST = /^sha256:[0-9a-f]{64}$/u;

export const sha256 = (bytes: Uint8Array): string =>
	`sha256:${createHash("sha256").update(bytes).digest("hex")}`;
export const releaseFile = (digest: string): string => `${digest.slice(7)}.mjs`;

export function readStaged(dir: string, digest: string): Uint8Array {
	if (!DIGEST.test(digest)) throw new Error(`${digest} is not a sha256 digest`);
	const bytes = readFileSync(join(dir, releaseFile(digest)));
	if (sha256(bytes) !== digest)
		throw new Error(
			`the staged controller is ${sha256(bytes)}, not the built ${digest}`,
		);
	return bytes;
}

export function stageController(
	input: Readonly<{ root: string; out: string }>,
): string {
	const built = mkdtempSync(join(tmpdir(), "hobo-controller-build-"));
	try {
		const run = spawnSync(
			process.execPath,
			[
				resolve(input.root, PACKAGE, "scripts/build-controller-release.mts"),
				`--out=${built}`,
			],
			{ cwd: input.root, stdio: "inherit" },
		);
		if (run.status !== 0)
			throw new Error("the controller release build failed");
		const [file, ...others] = readdirSync(built).filter((name) =>
			name.endsWith(".mjs"),
		);
		if (!file || others.length > 0)
			throw new Error("the build did not make exactly one controller");
		const digest = `sha256:${file.slice(0, -4)}`;
		const bytes = readStaged(built, digest);
		rmSync(input.out, { recursive: true, force: true });
		mkdirSync(input.out, { recursive: true });
		writeFileSync(join(input.out, file), bytes);
		return digest;
	} finally {
		rmSync(built, { recursive: true, force: true });
	}
}

export function selfCheckController(
	input: Readonly<{ dir: string; digest: string; checkout: string }>,
): void {
	readStaged(input.dir, input.digest);
	const home = mkdtempSync(join(tmpdir(), "hobo-controller-check-"));
	try {
		const run = spawnSync(
			process.execPath,
			[resolve(input.dir, releaseFile(input.digest)), "--self-check"],
			{
				cwd: home,
				env: {
					PATH: process.env.PATH,
					HOME: home,
					HOBO_CI_DEPS_ROOT: resolve(input.checkout),
				},
				encoding: "utf8",
				timeout: 120_000,
			},
		);
		if (run.status !== 0)
			throw new Error(
				`the controller release does not start: ${run.stderr || (run.error?.message ?? "no output")}`,
			);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

function main(argv: readonly string[]): void {
	const { positionals, values } = parseArgs({
		args: [...argv],
		allowPositionals: true,
		options: {
			staged: { type: "string" },
			digest: { type: "string" },
			"github-output": { type: "string" },
		},
	});
	if (!values.staged) throw new Error("--staged is required");
	const staged = resolve(values.staged);
	const [command] = positionals;
	if (command === "stage") {
		const line = `digest=${stageController({ root: ROOT, out: staged })}`;
		console.log(line);
		if (values["github-output"])
			appendFileSync(values["github-output"], `${line}\n`);
		return;
	}
	if (command !== "check") throw new Error("expected stage or check");
	if (!values.digest) throw new Error("--digest is required");
	selfCheckController({ dir: staged, digest: values.digest, checkout: ROOT });
	console.log(`started ${values.digest}`);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href)
	main(process.argv.slice(2));
