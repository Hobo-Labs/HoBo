import { fileURLToPath } from "node:url";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("priority.mts") },
	{ proof: proof("workflow-machine.mts") },
	...["ignore-path", "inherit-job"].map((mutation) => ({
		proof: proof("workflow-machine.mts"),
		env: { CI_MANIFEST_PROOF_MUTATION: mutation },
		expect: "counterexample" as const,
		label: mutation,
		fails: "FAIL workflow manifest precedence sat",
	})),
]);
