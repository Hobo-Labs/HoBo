import { eslintCompatPlugin } from "@oxlint/plugins";

import { noLifoGlobalRestoreRule } from "./rules/no-lifo-global-restore.ts";
import { noUnboundedModuleCacheRule } from "./rules/no-unbounded-module-cache.ts";
import { noUnguardedFreshnessRule } from "./rules/no-unguarded-freshness.ts";

const antiSlopHoboPlugin = eslintCompatPlugin({
	meta: { name: "anti-slop-hobo" },
	rules: {
		"no-lifo-global-restore": noLifoGlobalRestoreRule,
		"no-unbounded-module-cache": noUnboundedModuleCacheRule,
		"no-unguarded-freshness": noUnguardedFreshnessRule,
	},
});

export default antiSlopHoboPlugin;
