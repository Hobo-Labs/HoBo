import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

checkProofs([
	{ proof: proof("authority.py") },
	...mutants(proof("authority.py"), "YARD_GENERATION_AUTHORITY_MUTATION", [
		"policy",
		"runtime",
		"connector",
		"effect",
		"hold",
		"post",
		"pin",
		"mark",
		"report",
		"snapshot",
	]),
]);
