import { fileURLToPath } from "node:url";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

checkProofs([
	{ proof: proof("result_snapshot.py") },
	{ proof: proof("input_snapshot.py") },
	{ proof: proof("run_id_boundary.py") },
	{ proof: proof("terminal_history.py") },
	{ proof: proof("step_journal.py") },
]);
