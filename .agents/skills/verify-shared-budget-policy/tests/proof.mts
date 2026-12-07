import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

checkProofs([
	{ proof: proof("policy_proof.py") },
	...mutants(proof("policy_proof.py"), "SHARED_POLICY_PROOF_MUTATION", [
		"omit-cost",
		"omit-native",
	]),
]);
