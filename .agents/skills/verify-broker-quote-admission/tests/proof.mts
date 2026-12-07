import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

checkProofs([
	{ proof: proof("guards.py") },
	...mutants(proof("guards.py"), "BROKER_ADMISSION_PROOF_MUTATION", [
		"fresh",
		"environment",
		"catalog",
		"hold",
		"gate",
		"amount",
	]),
]);
