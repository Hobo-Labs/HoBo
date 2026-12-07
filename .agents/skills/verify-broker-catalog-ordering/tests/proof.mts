import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

checkProofs([
	{ proof: proof("ordering.py") },
	...mutants(proof("ordering.py"), "BROKER_RANKING_PROOF_MUTATION", [
		"price",
		"unit",
		"identity",
		"exact",
		"tie",
	]),
]);
