import { fileURLToPath } from "node:url";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

checkProofs([
	{ proof: proof("timers.py") },
	{ proof: proof("local_lease.py") },
	{ proof: proof("replay_binding.py") },
	{ proof: proof("run_identity.py") },
]);
