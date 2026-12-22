import { fileURLToPath } from "node:url";
import { mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = fileURLToPath(new URL("../proof/routing.mts", import.meta.url));
const negatives = new Map([
	["last", "minimal against previous eligible witness"],
	["unfiltered", "first candidate after empty prefix"],
	["ignore-tie", "minimal against new eligible witness"],
	["switch", "commit belongs to reader and current revision"],
	["blind", "commit belongs to reader and current revision"],
]);
export const obligations = [
	{ proof, env: { PROVIDER_MUTATION: "none" } },
	...mutants(
		proof,
		"PROVIDER_MUTATION",
		[...negatives.keys()],
		(name) => "FAIL " + negatives.get(name) + ": sat",
	),
];
