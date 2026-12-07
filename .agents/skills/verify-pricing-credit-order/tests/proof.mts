import { fileURLToPath } from "node:url";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

checkProofs([
	{ proof: proof("credit_induction.py") },
	{ proof: proof("source_induction.py") },
	{ proof: proof("value_induction.py") },
]);
