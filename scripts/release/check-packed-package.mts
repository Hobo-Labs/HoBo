#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, matchesGlob, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { SEMVER_CORE } from "../lib/release-version.mts";

const EntryPaths: z.ZodType<string[]> = z.lazy(() =>
	z.union([
		z.string().transform((path) => [posix.normalize(path)]),
		z.null().transform(() => []),
		z
			.record(z.string(), EntryPaths)
			.transform((conditions) => Object.values(conditions).flat()),
	]),
);

const Manifest = z.object({
	name: z.string(),
	version: z.string(),
	main: EntryPaths.default([]),
	types: EntryPaths.default([]),
	exports: EntryPaths.default([]),
});

const Packed = z.object({ files: z.array(z.object({ path: z.string() })) });
const PackReport = z
	.union([z.array(Packed), z.record(z.string(), Packed)])
	.transform((report) => Object.values(report))
	.pipe(z.tuple([Packed]));

export function packedPackageProblems(dir: string): string[] {
	const { name, version, main, types, exports } = Manifest.parse(
		JSON.parse(readFileSync(join(dir, "package.json"), "utf8")),
	);
	const report = execFileSync(
		"npm",
		["pack", "--dry-run", "--ignore-scripts", "--json"],
		{ cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
	);
	const [{ files }] = PackReport.parse(JSON.parse(report));
	const entries = [...new Set([...main, ...types, ...exports])];
	return [
		...(SEMVER_CORE.test(version)
			? []
			: [`${name}: version ${version} is not a semantic version`]),
		...(entries.length === 0 ? [`${name}: declares no entry point`] : []),
		...entries
			.filter((entry) => !files.some(({ path }) => matchesGlob(path, entry)))
			.map((entry) => `${name}: ${entry} is declared but not packed`),
	];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const [dir] = process.argv.slice(2);
	if (!dir) throw new Error("usage: check-packed-package.mts <package-dir>");
	const problems = packedPackageProblems(dir);
	for (const problem of problems) console.error(`::error::${problem}`);
	if (problems.length > 0) process.exit(1);
	console.log(`${dir}: every declared entry point is packed`);
}
