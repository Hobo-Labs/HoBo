import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runModelCheck } from "@hobo/model-check";

const models = fileURLToPath(new URL("../models/", import.meta.url));
const design = readFileSync(join(models, "QueueRecovery.cfg"), "utf8");

const smallBounds = { MaxRuns: "2", Slots: "1" };
const everyWakeupReaps = '{"requested", "completed", "other"}';

const controls: Readonly<
	Record<string, Readonly<{ constants: Record<string, string>; breaks: string }>>
> = {
	"the workflow before HOBO-1261": {
		constants: {
			RequestedChain: '"ci-queue-recovery-reroute"',
			CompletedChain: '"ci-queue-recovery-orphans"',
			OtherChain: '"ci-queue-recovery-reroute"',
			ReapingWakeups: '{"completed"}',
			WaitsForAge: "FALSE",
		},
		breaks: "DeadRunsEnd",
	},
	"every wakeup cancels orphans, but a pass leaves a young one": {
		constants: { ReapingWakeups: everyWakeupReaps, WaitsForAge: "FALSE" },
		breaks: "DeadRunsEnd",
	},
	"a wakeup that cancels nothing displaces one that does": {
		constants: { ReapingWakeups: '{"requested", "completed"}' },
		breaks: "DeadRunsEnd",
	},
	"running work never ends": {
		constants: { WorkEnds: "FALSE" },
		breaks: "DeadRunsEnd",
	},
	"trusting the queue's ref listing": {
		constants: { Mutation: '"trust-ref-listing"' },
		breaks: "LiveRunNeverCancelled",
	},
	"ignoring the minimum age": {
		constants: { WaitsForAge: "FALSE", Mutation: '"ignore-age"' },
		breaks: "YoungRunNeverCancelled",
	},
};

function configure(constants: Readonly<Record<string, string>>): string {
	return Object.entries(constants).reduce((config, [name, value]) => {
		const line = new RegExp(`^( +${name} = ).*$`, "mu");
		assert.match(config, line);
		return config.replace(line, (_whole, assignment: string) => assignment + value);
	}, design);
}

function violated(config: string): string {
	const directory = mkdtempSync(join(tmpdir(), "hobo-queue-recovery-"));
	try {
		copyFileSync(join(models, "QueueRecovery.tla"), join(directory, "QueueRecovery.tla"));
		writeFileSync(join(directory, "Control.cfg"), config);
		const run = runModelCheck(
			["-workers", "1", "-fp", "0", "-lncheck", "final", "-metadir", join(directory, "states"), "-config", "Control.cfg", "QueueRecovery.tla"],
			{ cwd: directory },
		);
		if (run.error) throw run.error;
		const output = `${run.stdout}\n${run.stderr}`;
		if (/No error has been found/u.test(output)) return "nothing";
		if (/Temporal propert(?:ies were|y \S+ was) violated/u.test(output)) return "DeadRunsEnd";
		return /Invariant (\w+) is violated/u.exec(output)?.[1] ?? output.slice(-1500);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

assert.equal(violated(configure(smallBounds)), "nothing", "the design at the bounds the controls use");
for (const [name, { constants, breaks }] of Object.entries(controls)) {
	assert.equal(violated(configure({ ...smallBounds, ...constants })), breaks, name);
	console.log(`Expected counterexample to ${breaks}: ${name}`);
}
