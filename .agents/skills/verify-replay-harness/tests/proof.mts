import { fileURLToPath } from "node:url";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

checkProofs([
	{ proof: proof("cleanup.py") },
	{ proof: proof("vector.py") },
	{ proof: proof("snapshot.py") },
	{ proof: proof("sequence_safety.py") },
]);
