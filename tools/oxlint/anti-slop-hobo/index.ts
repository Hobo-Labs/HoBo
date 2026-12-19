import { eslintCompatPlugin } from "@oxlint/plugins";

import { noFailOpenDecisionRule } from "./rules/no-fail-open-decision.ts";
import { noRecencyCorrelatedResultRule } from "./rules/no-recency-correlated-result.ts";
import { noUnboundedModuleCacheRule } from "./rules/no-unbounded-module-cache.ts";
import { noUnguardedFreshnessRule } from "./rules/no-unguarded-freshness.ts";
import { noUnstrippedHeaderForwardRule } from "./rules/no-unstripped-header-forward.ts";
import { requireLoopbackGuardRule } from "./rules/require-loopback-guard.ts";

const antiSlopHoboPlugin = eslintCompatPlugin({
	meta: { name: "anti-slop-hobo" },
	rules: {
		"no-fail-open-decision": noFailOpenDecisionRule,
		"no-recency-correlated-result": noRecencyCorrelatedResultRule,
		"no-unbounded-module-cache": noUnboundedModuleCacheRule,
		"no-unguarded-freshness": noUnguardedFreshnessRule,
		"require-loopback-guard": requireLoopbackGuardRule,
		"no-unstripped-header-forward": noUnstrippedHeaderForwardRule,
	},
});

export default antiSlopHoboPlugin;
