import { eslintCompatPlugin } from "@oxlint/plugins";

import { noArgvOptionInjectionRule } from "./rules/no-argv-option-injection.ts";
import { noChainedTypeAssertionsRule } from "./rules/no-chained-type-assertions.ts";
import { noConditionalEmptyObjectSpreadRule } from "./rules/no-conditional-empty-object-spread.ts";
import { noDirectTokenVerifyRule } from "./rules/no-direct-token-verify.ts";
import { noKnownValueWideningRule } from "./rules/no-known-value-widening.ts";
import { noModuleMockingRule } from "./rules/no-module-mocking.ts";
import { noObjectParametersRule } from "./rules/no-object-parameters.ts";
import { noPartialOrderComparisonRule } from "./rules/no-partial-order-comparison.ts";
import { noReflectApplyRule } from "./rules/no-reflect-apply.ts";
import { noReflectGetRule } from "./rules/no-reflect-get.ts";
import { noRuntimeTypeofRule } from "./rules/no-runtime-typeof.ts";
import { noSecretArgvRule } from "./rules/no-secret-argv.ts";
import { noForbiddenTermInSymbolNamesRule } from "./rules/no-shape-in-symbol-names.ts";
import { noUncheckedArchiveJoinRule } from "./rules/no-unchecked-archive-join.ts";
import { noUnknownParametersRule } from "./rules/no-unknown-parameters.ts";
import { noUnknownReturnsRule } from "./rules/no-unknown-returns.ts";
import { noUnknownTypeAliasesRule } from "./rules/no-unknown-type-aliases.ts";
import { noUntrustedRecordMemberAccessRule } from "./rules/no-untrusted-record-member-access.ts";
import { noUnsafeDictionaryTypeRule } from "./rules/no-unsafe-dictionary-type.ts";
import { noVariableTimeSecretComparisonRule } from "./rules/no-variable-time-secret-comparison.ts";
import { noWidenThenAssertRule } from "./rules/no-widen-then-assert.ts";
import { requireSafetyCommentForTypeAssertionRule } from "./rules/require-safety-comment-for-type-assertion.ts";

/** Generic Oxlint rules that reject low-evidence and low-signal implementation patterns. */
const antiSlopPlugin = eslintCompatPlugin({
	meta: { name: "anti-slop" },
	rules: {
		"no-argv-option-injection": noArgvOptionInjectionRule,
		"no-chained-type-assertions": noChainedTypeAssertionsRule,
		"no-conditional-empty-object-spread": noConditionalEmptyObjectSpreadRule,
		"no-direct-token-verify": noDirectTokenVerifyRule,
		"no-known-value-widening": noKnownValueWideningRule,
		"no-module-mocking": noModuleMockingRule,
		"no-object-parameters": noObjectParametersRule,
		"no-partial-order-comparison": noPartialOrderComparisonRule,
		"no-reflect-apply": noReflectApplyRule,
		"no-reflect-get": noReflectGetRule,
		"no-runtime-typeof": noRuntimeTypeofRule,
		"no-secret-argv": noSecretArgvRule,
		"no-unsafe-dictionary-type": noUnsafeDictionaryTypeRule,
		"no-untrusted-record-member-access": noUntrustedRecordMemberAccessRule,
		"no-shape-in-symbol-names": noForbiddenTermInSymbolNamesRule,
		"no-unchecked-archive-join": noUncheckedArchiveJoinRule,
		"no-unknown-parameters": noUnknownParametersRule,
		"no-unknown-returns": noUnknownReturnsRule,
		"no-unknown-type-aliases": noUnknownTypeAliasesRule,
		"no-variable-time-secret-comparison": noVariableTimeSecretComparisonRule,
		"no-widen-then-assert": noWidenThenAssertRule,
		"require-safety-comment-for-type-assertion": requireSafetyCommentForTypeAssertionRule,
	},
});

export default antiSlopPlugin;
