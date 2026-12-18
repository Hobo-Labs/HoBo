import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runModelCheck } from "../../../../scripts/lib/model-check.mts";

const MUTANTS = [
	{ clock: "stamp", hostMax: 4, jumps: 0 },
	{ clock: "newest", hostMax: 4, jumps: 0 },
	{ clock: "acknowledged", hostMax: 4, jumps: 0 },
	{ clock: "capped", hostMax: 4, jumps: 0 },
	{ clock: "kept", hostMax: 6, jumps: 2 },
	{ clock: "anchored", hostMax: 6, jumps: 2 },
] as const;

const scratch = mkdtempSync(path.join(os.tmpdir(), "hobo-webhook-inbox-model-"));
try {
	copyFileSync(
		fileURLToPath(new URL("../models/WebhookInbox.tla", import.meta.url)),
		path.join(scratch, "WebhookInbox.tla"),
	);
	for (const { clock, hostMax, jumps } of MUTANTS) {
		writeFileSync(
			path.join(scratch, "Mutant.cfg"),
			`CONSTANTS Ids = {d1, d2, d3}\n          MaxTime = 4\n          HostMax = ${hostMax}\n          MaxJumps = ${jumps}\n          Retention = 2\n          Step = 1\n          Redelivery = 1\n          PruneClock = "${clock}"\nSPECIFICATION Spec\nINVARIANT AtMostOnce\n`,
		);
		const result = runModelCheck(
			["-workers", "1", "-config", "Mutant.cfg", "WebhookInbox.tla"],
			{ cwd: scratch },
		);
		if (result.error) throw result.error;
		const output = `${result.stdout}\n${result.stderr}`;
		if (result.status === 0 || !output.includes("Invariant AtMostOnce is violated")) {
			process.stderr.write(output);
			throw new Error(`expected an AtMostOnce counterexample when pruning by ${clock}`);
		}
		process.stdout.write(`Expected webhook inbox counterexample: prune by ${clock}\n`);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
