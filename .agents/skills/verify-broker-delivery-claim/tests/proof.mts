import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

checkProofs([
	{ proof: proof("induction.py") },
	...mutants(proof("induction.py"), "BROKER_DELIVERY_PROOF_MUTATION", [
		"retry",
		"origin",
		"fresh",
		"context",
	]),
]);
