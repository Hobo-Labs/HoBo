import { eslintCompatPlugin } from "@oxlint/plugins";

import { noDirectDeploymentRecordReadRule } from "./rules/no-direct-deployment-record-read.ts";
import { noUnboundedModuleCacheRule } from "./rules/no-unbounded-module-cache.ts";
import { noUnguardedFreshnessRule } from "./rules/no-unguarded-freshness.ts";

const antiSlopHoboPlugin = eslintCompatPlugin({
	meta: { name: "anti-slop-hobo" },
	rules: {
		"no-direct-deployment-record-read": noDirectDeploymentRecordReadRule,
		"no-unbounded-module-cache": noUnboundedModuleCacheRule,
		"no-unguarded-freshness": noUnguardedFreshnessRule,
	},
});

export default antiSlopHoboPlugin;
