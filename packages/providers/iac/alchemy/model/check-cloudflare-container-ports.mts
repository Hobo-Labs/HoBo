import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "CloudflareContainerPorts.tla"), "utf8");
const config = readFileSync(join(root, "CloudflareContainerPorts.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-cloudflare-container-ports-"));
function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(
		`${path}.tla`,
		source.replaceAll("CloudflareContainerPorts", name),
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
	check("CloudflareContainerPorts", model, config);
	const guard = String.raw`/\ ~mapped /\ NonEmpty /\ Private /\ Unique`;
	if (model.split(guard).length !== 2) throw new Error("model guard changed");
	for (const [index, replacement] of [
		String.raw`/\ ~mapped /\ TRUE /\ Private /\ Unique`,
		String.raw`/\ ~mapped /\ NonEmpty /\ TRUE /\ Unique`,
		String.raw`/\ ~mapped /\ NonEmpty /\ Private /\ TRUE`,
	].entries())
		check(
			`CloudflareContainerPortsGuard${index}`,
			model.replace(guard, replacement),
			config,
			"SafeMapping",
		);
	const assignment = "output' = declared";
	if (model.split(assignment).length !== 2)
		throw new Error("model output changed");
	check(
		"CloudflareContainerPortsDropped",
		model.replace(
			assignment,
			`output' = [name \\in Names |-> IF name = "metrics" THEN Absent ELSE declared[name]]`,
		),
		config,
		"SafeMapping",
	);
	check(
		"CloudflareContainerPortsWitness",
		model,
		`${config}\nINVARIANT WitnessTwoPorts\n`,
		"WitnessTwoPorts",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
