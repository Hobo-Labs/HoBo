import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

checkProofs([
	{ proof: proof("induction.py") },
	...mutants(proof("induction.py"), "HOSTING_TIME_PROOF_MUTATION", [
		"future",
		"equality",
	]),
	{ proof: proof("bridge_induction.py") },
	...mutants(proof("bridge_induction.py"), "HOSTING_BRIDGE_PROOF_MUTATION", ["truncate"]),
]);
