import { eslintCompatPlugin } from "@oxlint/plugins";

import { noDirectDeploymentRecordReadRule } from "./rules/no-direct-deployment-record-read.ts";
import { noFailOpenDecisionRule } from "./rules/no-fail-open-decision.ts";
import { noInteractivePackageManagerSpawnRule } from "./rules/no-interactive-package-manager-spawn.ts";
import { noRecencyCorrelatedResultRule } from "./rules/no-recency-correlated-result.ts";
import { noUnboundedModuleCacheRule } from "./rules/no-unbounded-module-cache.ts";
import { noUnguardedFreshnessRule } from "./rules/no-unguarded-freshness.ts";
import { noUnstrippedHeaderForwardRule } from "./rules/no-unstripped-header-forward.ts";
import { requireLoopbackGuardRule } from "./rules/require-loopback-guard.ts";
import { requireProcessGroupGuardRule } from "./rules/require-process-group-guard.ts";

const antiSlopHoboPlugin = eslintCompatPlugin({
	meta: { name: "anti-slop-hobo" },
	rules: {
		"no-direct-deployment-record-read": noDirectDeploymentRecordReadRule,
		"no-fail-open-decision": noFailOpenDecisionRule,
		"no-interactive-package-manager-spawn":
			noInteractivePackageManagerSpawnRule,
		"no-recency-correlated-result": noRecencyCorrelatedResultRule,
		"no-unbounded-module-cache": noUnboundedModuleCacheRule,
		"no-unguarded-freshness": noUnguardedFreshnessRule,
		"require-loopback-guard": requireLoopbackGuardRule,
		"no-unstripped-header-forward": noUnstrippedHeaderForwardRule,
		"require-process-group-guard": requireProcessGroupGuardRule,
	},
});

export default antiSlopHoboPlugin;
