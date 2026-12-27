import { fileURLToPath } from "node:url";
import {
	killCodeMutants,
	killModelMutants,
} from "../../../../scripts/checks/mutation-harness.mts";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

const skill = (relative: string) => fileURLToPath(new URL(`../${relative}`, import.meta.url));

killModelMutants(skill("models"), [
	{
		label: "qualification without pass",
		model: "Promotion",
		invariant: "QualificationRequiresPass",
		before:
			'Qualify == /\\ phase = "verified" /\\ verdict = "pass" /\\ qualified\' = TRUE\n           /\\ phase\' = "qualified" /\\ UNCHANGED verdict',
		after:
			'Qualify == /\\ phase \\in {"verified", "compensating"} /\\ qualified\' = TRUE\n           /\\ phase\' = "qualified" /\\ UNCHANGED verdict',
	},
	{
		label: "accept every binding",
		model: "PromotionBinding",
		invariant: "NoFalseAcknowledgement",
		before:
			'/\\ phase\' = [phase EXCEPT ![c] = IF journal = Identity(c) THEN "accepted" ELSE "rejected"]',
		after: '/\\ phase\' = [phase EXCEPT ![c] = "accepted"]',
	},
	{
		label: "reject every binding",
		model: "PromotionBinding",
		invariant: "NoFalseRejection",
		before:
			'/\\ phase\' = [phase EXCEPT ![c] = IF journal = Identity(c) THEN "accepted" ELSE "rejected"]',
		after: '/\\ phase\' = [phase EXCEPT ![c] = "rejected"]',
	},
	{
		label: "repeat rollback after Set change",
		model: "RollbackRetry",
		invariant: "NoSecondSetChange",
		before: "/\\ claimed /\\ ~recorded /\\ current = base /\\ effects < 2",
		after: "/\\ claimed /\\ ~recorded /\\ effects < 2",
	},
	{
		label: "roll back while a retry is left",
		model: "ReleaseRetry",
		invariant: "RetryableKeepsRollout",
		before: "/\\ observed \\in Codes /\\ ~MayRetry",
		after: "/\\ observed \\in Codes",
	},
	{
		label: "retry a permanent refusal",
		model: "ReleaseRetry",
		invariant: "PermanentStops",
		before: 'MayRetry == observed = "retryable" /\\ blocked < MaxPasses',
		after: "MayRetry == observed \\in Codes /\\ blocked < MaxPasses",
	},
]);

const source = "src/promotion/service.ts";
const verification = "test/promotion/verification.property.test.ts";
const binding = "test/promotion/request-binding.property.test.ts";
await killCodeMutants({
	pkg: "packages/internal/cd/core",
	config: skill("models/vitest.config.mts"),
	restore: [binding, verification],
	cases: [
		{
			label: "verification pass guard",
			source,
			test: verification,
			before: "if (result.verdict !== VerificationVerdict.PASS)",
			after: "if (false)",
			pattern: "never requests qualification",
		},
		{
			label: "post-append request binding",
			source,
			test: binding,
			before: "if (!sameRequest(persisted, input, intent, preview))",
			after: "if (false)",
			pattern: "refuses one of two different requests",
		},
		{
			label: "rollback request binding",
			source,
			test: binding,
			before: "if (reservation.meta?.rollbackRequestFingerprint !== fingerprint)",
			after: "if (false)",
			pattern: "claims a rollback key",
		},
		{
			label: "rollback current-Set guard",
			source,
			test: binding,
			before: "`${rollbackId}:${attempts}`,\n\t\t\t\t\t\tctx,\n\t\t\t\t\t\tclaim,\n\t\t\t\t\t\ttrue,",
			after: "`${rollbackId}:${attempts}`,\n\t\t\t\t\t\tctx,\n\t\t\t\t\t\tclaim,\n\t\t\t\t\t\tfalse,",
			pattern: "does not undo a Set installed",
		},
		{
			label: "target execution order",
			source,
			test: binding,
			before:
				"version: 1,\n\t\t\t\tbuildId: input.buildId,\n\t\t\t\ttargets: [...input.targets],",
			after:
				"version: 1,\n\t\t\t\tbuildId: input.buildId,\n\t\t\t\ttargets: [...input.targets].sort(),",
			pattern: "binds the target execution order",
		},
	],
});

await checkProofs([
	{
		proof: skill("proof/binding_induction.mts"),
		env: { PROMOTION_PROOF_MUTATION: "omit-binding-check" },
		expect: "counterexample",
		label: "omitted binding check",
		fails: "FAIL acknowledgement matches claimed identity",
	},
]);
