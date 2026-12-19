import { eslintCompatPlugin } from "@oxlint/plugins";

import { noHandmadeProviderFakeRule } from "./rules/no-handmade-provider-fake.ts";
import { noUnboundedModuleCacheRule } from "./rules/no-unbounded-module-cache.ts";
import { noUnguardedFreshnessRule } from "./rules/no-unguarded-freshness.ts";

const antiSlopHoboPlugin = eslintCompatPlugin({
	meta: { name: "anti-slop-hobo" },
	rules: {
		"no-handmade-provider-fake": noHandmadeProviderFakeRule,
		"no-unbounded-module-cache": noUnboundedModuleCacheRule,
		"no-unguarded-freshness": noUnguardedFreshnessRule,
	},
});

export default antiSlopHoboPlugin;
