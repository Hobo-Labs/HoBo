import { eslintCompatPlugin } from "@oxlint/plugins";

import { noFailOpenDecisionRule } from "./rules/no-fail-open-decision.ts";
import { noUnboundedModuleCacheRule } from "./rules/no-unbounded-module-cache.ts";
import { noUnguardedFreshnessRule } from "./rules/no-unguarded-freshness.ts";

const antiSlopHoboPlugin = eslintCompatPlugin({
	meta: { name: "anti-slop-hobo" },
	rules: {
		"no-fail-open-decision": noFailOpenDecisionRule,
		"no-unbounded-module-cache": noUnboundedModuleCacheRule,
		"no-unguarded-freshness": noUnguardedFreshnessRule,
	},
});

export default antiSlopHoboPlugin;
