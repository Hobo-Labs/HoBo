import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(
	join(root, "CloudflareContainerMapping.tla"),
	"utf8",
);
const config = readFileSync(
	join(root, "CloudflareContainerMapping.cfg"),
	"utf8",
);
const scratch = mkdtempSync(join(tmpdir(), "hobo-cloudflare-container-model-"));
function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(
		`${path}.tla`,
		source.replaceAll("CloudflareContainerMapping", name),
	);
	writeFileSync(`${path}.cfg`, cfg);
	const result = runBoundedModelCheck(
		[
			"-workers",
			"1",
			"-metadir",
			`${path}-states`,
			"-config",
			`${path}.cfg`,
			`${path}.tla`,
		],
		scratch,
	);
	assertModelCheckExited(result);
	const output = `${result.stdout}\n${result.stderr}`;
	if (invariant === undefined) {
		if (result.status !== 0 || !output.includes("No error has been found"))
			throw new Error(`${name} failed:\n${output}`);
		process.stdout.write(
			`${name}: ${output.match(/\d+ states generated, \d+ distinct states found/u)?.[0] ?? "checked"}\n`,
		);
		return;
	}
	if (
		result.status === 0 ||
		!output.includes(`Invariant ${invariant} is violated`)
	)
		throw new Error(`${name} did not violate ${invariant}:\n${output}`);
	process.stdout.write(`${name}: ${invariant} counterexample found\n`);
}
try {
	check("CloudflareContainerMapping", model, config);
	const original = String.raw`/\ ~mapped /\ pinned /\ privatePort /\ validEnv /\ standalone`;
	if (model.split(original).length !== 2)
		throw new Error("model mutation target changed");
	const mutations = [
		String.raw`/\ ~mapped /\ TRUE /\ privatePort /\ validEnv /\ standalone`,
		String.raw`/\ ~mapped /\ pinned /\ TRUE /\ validEnv /\ standalone`,
		String.raw`/\ ~mapped /\ pinned /\ privatePort /\ TRUE /\ standalone`,
		String.raw`/\ ~mapped /\ pinned /\ privatePort /\ validEnv /\ TRUE`,
	];
	for (const [index, replacement] of mutations.entries())
		check(
			`CloudflareContainerMutation${index}`,
			model.replace(original, replacement),
			config,
			"SafeMapping",
		);
	for (const field of ["imagePreserved", "portPreserved", "envPreserved"]) {
		const assignment = `${field}' = TRUE`;
		if (model.split(assignment).length !== 2)
			throw new Error("model preservation target changed");
		check(
			`CloudflareContainer${field}Mutation`,
			model.replace(assignment, `${field}' = FALSE`),
			config,
			"SafeMapping",
		);
	}
	check(
		"CloudflareContainerWitness",
		model,
		`${config}\nINVARIANT WitnessMapped\n`,
		"WitnessMapped",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
