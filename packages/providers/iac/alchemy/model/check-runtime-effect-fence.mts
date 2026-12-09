import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertTlcExited,
	runBoundedTlc,
} from "../../../../../scripts/lib/bounded-tlc.ts";

const configured = process.env.HOBO_TLA_TOOLS;
if (!configured) throw new Error("Set HOBO_TLA_TOOLS to tla2tools 1.7.4");
const jar = resolve(configured);
if (
	createHash("sha256").update(readFileSync(jar)).digest("hex") !==
	"936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
)
	throw new Error("TLA+ tool digest does not match the pinned release");
const root = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(root, "RuntimeEffectFence.tla"), "utf8");
const config = readFileSync(join(root, "RuntimeEffectFence.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-runtime-effect-model-"));
function check(name: string, model: string, cfg: string, violation?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, model.replaceAll("RuntimeEffectFence", name));
	writeFileSync(`${path}.cfg`, cfg);
	const result = runBoundedTlc(
		jar,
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
	assertTlcExited(result);
	const output = `${result.stdout}\n${result.stderr}`;
	if (violation === undefined) {
		if (result.status !== 0 || !output.includes("No error has been found"))
			throw new Error(`${name} failed:\n${output}`);
		process.stdout.write(
			`${name}: ${output.match(/\d+ states generated, \d+ distinct states found/u)?.[0] ?? "checked"}\n`,
		);
		return;
	}
	if (
		result.status === 0 ||
		!output.includes(`Invariant ${violation} is violated`)
	)
		throw new Error(`${name} did not violate ${violation}:\n${output}`);
	process.stdout.write(`${name}: ${violation} counterexample found\n`);
}
try {
	check("RuntimeEffectFence", source, config);
	const before = String.raw`/\ checked /\ ~dispatched /\ Valid`;
	if (source.split(before).length !== 2)
		throw new Error("dispatch guard changed");
	check(
		"RuntimeEffectNoRecheck",
		source.replace(before, String.raw`/\ checked /\ ~dispatched`),
		config,
		"NoUnsafeDispatch",
	);
	const assessGuard = String.raw`/\ checked /\ ~assessed /\ ~dispatched /\ Valid`;
	if (source.split(assessGuard).length !== 2)
		throw new Error("assessment guard changed");
	check(
		"RuntimeEffectStaleAssessment",
		source.replace(
			assessGuard,
			String.raw`/\ checked /\ ~assessed /\ ~dispatched`,
		),
		config,
		"NoUnsafeAssessment",
	);
	for (const witness of [
		"WitnessDispatch",
		"WitnessAssessment",
		"WitnessRevokedAfterInspection",
	])
		check(
			`RuntimeEffect${witness}`,
			source,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
