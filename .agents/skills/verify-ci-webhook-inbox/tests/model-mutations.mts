import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runModelCheck } from "../../../../scripts/lib/model-check.mts";

const scratch = mkdtempSync(path.join(os.tmpdir(), "hobo-webhook-inbox-model-"));
try {
	copyFileSync(
		fileURLToPath(new URL("../models/WebhookInbox.tla", import.meta.url)),
		path.join(scratch, "WebhookInbox.tla"),
	);
	for (const clock of ["stamp", "newest", "acknowledged", "capped"]) {
		writeFileSync(
			path.join(scratch, "Mutant.cfg"),
			`CONSTANTS Ids = {d1, d2, d3}\n          MaxTime = 4\n          Retention = 1\n          Redelivery = 1\n          PruneClock = "${clock}"\nSPECIFICATION Spec\nINVARIANT AtMostOnce\n`,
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
