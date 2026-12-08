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
const model = readFileSync(join(root, "CalendarSchedule.tla"), "utf8");
const config = readFileSync(join(root, "CalendarSchedule.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-rivet-calendar-model-"));

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("CalendarSchedule", name));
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
	check("CalendarSchedule", model, config);
	const mutations = [
		[
			'input.kind = "date" -> input.month \\in 1..12',
			'input.kind = "date" -> input.month \\in 0..13',
			"NoInvalidMonth",
		],
		[
			'input.kind = "date" -> input.month \\in 1..12',
			'input.kind = "date" -> input.month \\in 1..11',
			"NoFalseDenial",
		],
		["input.day <= MaxDay(input.month)", "input.day <= 31", "NoImpossibleDate"],
		[
			"input.day <= MaxDay(input.month)",
			"input.day < MaxDay(input.month)",
			"NoFalseDenial",
		],
		[
			'input.kind = "day-step" -> input.step \\in 1..31',
			'input.kind = "day-step" -> input.step \\in 0..32',
			"BoundedSteps",
		],
		[
			'input.kind = "week-step" -> input.step \\in 1..7',
			'input.kind = "week-step" -> input.step \\in 0..8',
			"BoundedSteps",
		],
		[
			'input.kind = "week-day" -> input.day \\in 0..6',
			'input.kind = "week-day" -> input.day \\in 0..7',
			"BoundedWeekday",
		],
		[
			'input.kind = "week-day" -> input.day \\in 0..6',
			'input.kind = "week-day" -> input.day \\in 1..6',
			"NoFalseDenial",
		],
		[
			'input.kind = "week-name" -> input.day \\in 0..6',
			'input.kind = "week-name" -> input.day \\in 0..7',
			"BoundedWeekday",
		],
		[
			'input.kind = "week-name" -> input.day \\in 0..6',
			'input.kind = "week-name" -> input.day \\in 1..6',
			"NoFalseDenial",
		],
		["input.day <= input.step", "input.day <= 7", "BoundedRange"],
		["input.day <= input.step", "input.day < input.step", "NoFalseDenial"],
		[
			'input.kind = "range-mixed" -> FALSE',
			'input.kind = "range-mixed" -> TRUE',
			"NoMixedRange",
		],
		[
			'input.kind = "day-step" -> input.step \\in 1..31',
			'input.kind = "day-step" -> input.step \\in 1..30',
			"NoFalseDenial",
		],
		[
			'input.kind = "week-step" -> input.step \\in 1..7',
			'input.kind = "week-step" -> input.step \\in 1..6',
			"NoFalseDenial",
		],
		[
			'input.kind = "both" -> FALSE',
			'input.kind = "both" -> TRUE',
			"NoAmbiguousDays",
		],
		[
			'input.kind = "wildcard" -> TRUE',
			'input.kind = "wildcard" -> FALSE',
			"WildcardAccepted",
		],
	];
	for (const [index, [from, to, invariant]] of mutations.entries()) {
		if (!model.includes(from)) throw new Error(`Missing mutation ${index}`);
		check(
			`CalendarScheduleMutation${index}`,
			model.replace(from, to),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"WitnessAccepted",
		"WitnessDenied",
		"WitnessRangeAccepted",
		"WitnessRangeDenied",
		"WitnessMixedDenied",
	]) {
		check(
			`CalendarSchedule${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
