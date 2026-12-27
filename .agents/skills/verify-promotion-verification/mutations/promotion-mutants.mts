import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
	repoPath,
	tail,
} from "../../../../scripts/checks/mutation-harness.mts";

const service = "src/promotion/service.ts";
const campExecution = "src/promotion/camp-execution.ts";
type Case = readonly [string, string, string, string, string?];

const cases: readonly Case[] =
	[
	[
		"verification",
		"if (result.verdict !== VerificationVerdict.PASS)",
		"if (false)",
		"verification.property.test.ts"
	],
	[
		"promotion-binding",
		"if (!sameRequest(persisted, input, intent, preview))",
		"if (false)",
		"request-binding.property.test.ts"
	],
	[
		"rollback-binding",
		"if (reservation.meta?.rollbackRequestFingerprint !== fingerprint)",
		"if (false)",
		"request-binding.property.test.ts"
	],
	[
		"request-snapshot",
		"const request = Object.freeze({ ...input });",
		"const request = input;",
		"request-binding.property.test.ts"
	],
	[
		"legacy-protocol",
		"if (reservation.meta?.rollbackExecutionProtocol !== 2)",
		"if (false)",
		"rollback-execution.test.ts"
	],
	[
		"stored-claim",
		"executionVerified =\n\t\t\t\t\t\tstored.length === 1 &&\n\t\t\t\t\t\tmatchesExecution(claimed) &&\n\t\t\t\t\t\tmatchesExecution(stored[0]);",
		"executionVerified = matchesExecution(claimed);",
		"rollback-execution.test.ts"
	],
	[
		"returned-claim",
		"\t\t\t\t\t\tmatchesExecution(claimed) &&\n",
		"",
		"rollback-execution.test.ts"
	],
	[
		"execution-token",
		"constantTimeEqual(event.meta?.rollbackExecutionToken, executionToken)",
		"true",
		"rollback-execution.test.ts"
	],
	[
		"camp-claim",
		"if (head.expiresAtMs !== undefined && ctx.now() < head.expiresAtMs)",
		"if (false)",
		"camp-execution-sqlite.test.ts",
		campExecution
	],
	[
		"camp-fence",
		"if (released || head.sagaId !== sagaId || head.expiresAtMs === undefined)",
		"if (false)",
		"camp-execution-sqlite.test.ts",
		campExecution
	],
	[
		"camp-in-doubt",
		"reconciles: () => reviewed,",
		"reconciles: () => true,",
		"camp-execution-sqlite.test.ts"
	],
	[
		"named-resume",
		"request.toSetId &&",
		"true &&",
		"camp-execution-sqlite.test.ts"
	]
];

const campCase = ([, , , test]: Case) => test === "camp-execution-sqlite.test.ts";

export const campCases = cases.filter(campCase);
export const requestCases = cases.filter((mutant) => !campCase(mutant));

export const checkPromotionMutants = (cases: readonly Case[]): Promise<void> =>
	fullSkillMutants({
		skill: ".agents/skills/verify-promotion-verification",
		prefix: "hobo-promotion-mutant-",
		cases,
		restoredEnv: { PROMOTION_VERIFY_PACKAGE_ROOT: repoPath("packages/internal/cd/core") },
		name: ([name]) => name,
		prepare: (temp, [name, before, after, , source = service]) => ({
			PROMOTION_VERIFY_PACKAGE_ROOT: mutatePackage(
				temp,
				"packages/internal/cd/core",
				"cd",
				source,
				(original) => replaceUnique(original, name, before, after),
			),
		}),
		killed: (output, [, , , test]) =>
			assertionFailure(output, `FAIL  test/promotion/${test} >`),
		report: (name, output) =>
			`${name}: expected a real-code assertion failure:\n${tail(output, 6000)}`,
		timeoutMs: 600_000,
		workers: 2,
		drain: true,
	});
