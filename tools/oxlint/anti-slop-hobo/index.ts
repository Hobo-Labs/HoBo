import { eslintCompatPlugin } from "@oxlint/plugins";

import { noFailOpenDecisionRule } from "./rules/no-fail-open-decision.ts";
import { noRecencyCorrelatedResultRule } from "./rules/no-recency-correlated-result.ts";
import { noUnboundedModuleCacheRule } from "./rules/no-unbounded-module-cache.ts";
import { noUnguardedFreshnessRule } from "./rules/no-unguarded-freshness.ts";
import { requireLoopbackGuardRule } from "./rules/require-loopback-guard.ts";
import { requireProcessGroupGuardRule } from "./rules/require-process-group-guard.ts";

const antiSlopHoboPlugin = eslintCompatPlugin({
	meta: { name: "anti-slop-hobo" },
	rules: {
		"no-fail-open-decision": noFailOpenDecisionRule,
		"no-recency-correlated-result": noRecencyCorrelatedResultRule,
		"no-unbounded-module-cache": noUnboundedModuleCacheRule,
		"no-unguarded-freshness": noUnguardedFreshnessRule,
		"require-loopback-guard": requireLoopbackGuardRule,
		"require-process-group-guard": requireProcessGroupGuardRule,
	},
});

export default antiSlopHoboPlugin;
