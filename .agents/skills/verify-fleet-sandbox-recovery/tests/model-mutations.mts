import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runModelCheck } from "@hobo/model-check";

const read = (name: string) =>
	readFileSync(new URL(`../models/${name}`, import.meta.url), "utf8");
const source = read("SandboxRecovery.tla");
const config = read("SandboxRecovery.cfg");

type Mutant = Readonly<{
	name: string;
	before: string;
	after: string;
	violates: string;
}>;

const MUTANTS: readonly Mutant[] = [
	{
		name: "a start recovers nothing",
		before: 'IF d = r \\/ dir[d] = "none" THEN "done"',
		after: 'IF TRUE THEN "done"',
		violates: "RecoveryLeavesNothing",
	},
	{
		name: "an agent publishes its directory before it listens",
		before: '/\\ life[a] = "listening" /\\ dir[a] = "starting"\n              /\\ life\'',
		after: '/\\ life[a] = "claiming" /\\ dir[a] = "starting"\n              /\\ life\'',
		violates: "RecoveryLeavesNothing",
	},
	{
		name: "recovery skips a directory another start took first",
		before: 'IF dir\'[d] = "dead" THEN "stop" ELSE "done"',
		after: 'IF dir[d] = Name(at[r][d]) THEN "stop" ELSE "done"',
		violates: "RecoveryLeavesNothing",
	},
	{
		name: "recovery takes a directory without asking its socket",
		before: 'ELSE IF Alive(d) THEN "answered"',
		after: 'ELSE IF FALSE THEN "answered"',
		violates: "LiveAgentsUntouched",
	},
	{
		name: "recovery removes by kind instead of by owner",
		before: "things \\ ({d} \\X kinds)",
		after: 'things \\ ({d, "foreign"} \\X kinds)',
		violates: "ForeignUntouched",
	},
	{
		name: "recovery deletes the files before cgroups and state",
		before: 'at\' = [at EXCEPT ![r][d] = "clear"]',
		after: 'at\' = [at EXCEPT ![r][d] = "files"]',
		violates: "EveryLeftoverHasItsRecord",
	},
	{
		name: "recovery does not wait for the dying runtime",
		before:
			"IF \\E kind \\in Processes : Has(d, kind)\n                   THEN /\\ \\E kind",
		after:
			'IF Has(d, "workload")\n                   THEN /\\ \\E kind',
		violates: "EveryLeftoverHasItsRecord",
	},
	{
		name: "destroy deletes the files although a removal failed",
		before:
			"IF \\E kind \\in Made : Has(a, kind)\n                       THEN",
		after: "IF FALSE\n                       THEN",
		violates: "EveryLeftoverHasItsRecord",
	},
];

for (const { name, before, after, violates } of MUTANTS) {
	if (source.split(before).length !== 2)
		throw new Error(`the mutation site is not unique: ${name}`);
	const scratch = mkdtempSync(join(tmpdir(), "hobo-sandbox-recovery-mutant-"));
	try {
		writeFileSync(
			join(scratch, "SandboxRecovery.tla"),
			source.replace(before, () => after),
		);
		writeFileSync(
			join(scratch, "Mutant.cfg"),
			config
				.split("\n")
				.filter(
					(line) => !line.startsWith("INVARIANT") || line.endsWith(violates),
				)
				.join("\n"),
		);
		const result = runModelCheck(
			["-workers", "1", "-config", "Mutant.cfg", "SandboxRecovery.tla"],
			{ cwd: scratch },
		);
		if (result.error) throw result.error;
		const output = `${result.stdout}\n${result.stderr}`;
		if (
			result.status === 0 ||
			!output.includes(`Invariant ${violates} is violated`)
		) {
			process.stderr.write(output);
			throw new Error(`expected a counterexample to ${violates}: ${name}`);
		}
		process.stdout.write(`Expected counterexample to ${violates}: ${name}\n`);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
