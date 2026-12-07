import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

const skillRoot = fileURLToPath(new URL("..", import.meta.url));

checkProofs(
	[
		"broker_induction.py",
		"scope_induction.py",
		"authorization_induction.py",
	].map((name) => ({ proof: path.join(skillRoot, "proof", name) })),
	{
		cwd: path.resolve(skillRoot, "../../.."),
		unset: [
			"BROKER_PROOF_MUTATION",
			"BROKER_SCOPE_PROOF_MUTATION",
			"BROKER_QUOTE_PROOF_MUTATION",
		],
	},
);
