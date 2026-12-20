import { eslintCompatPlugin } from "@oxlint/plugins";
import { noAmbientAiProviderKeyRule } from "./rules/no-ambient-ai-provider-key.ts";
import { noDirectDeploymentRecordReadRule } from "./rules/no-direct-deployment-record-read.ts";
import { noEnvironmentCredentialRule } from "./rules/no-environment-credential.ts";
import { noFailOpenDecisionRule } from "./rules/no-fail-open-decision.ts";
import { noHandleClearedBeforeRevokeRule } from "./rules/no-handle-cleared-before-revoke.ts";
import { noNotFoundAsRevokedRule } from "./rules/no-not-found-as-revoked.ts";
import { noRawMcpHandshakeNameRule } from "./rules/no-raw-mcp-handshake-name.ts";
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
		"no-ambient-ai-provider-key": noAmbientAiProviderKeyRule,
		"no-environment-credential": noEnvironmentCredentialRule,
		"no-fail-open-decision": noFailOpenDecisionRule,
		"no-handle-cleared-before-revoke": noHandleClearedBeforeRevokeRule,
		"no-not-found-as-revoked": noNotFoundAsRevokedRule,
		"no-raw-mcp-handshake-name": noRawMcpHandshakeNameRule,
		"no-recency-correlated-result": noRecencyCorrelatedResultRule,
		"no-unbounded-module-cache": noUnboundedModuleCacheRule,
		"no-unguarded-freshness": noUnguardedFreshnessRule,
		"require-loopback-guard": requireLoopbackGuardRule,
		"no-unstripped-header-forward": noUnstrippedHeaderForwardRule,
		"require-process-group-guard": requireProcessGroupGuardRule,
	},
});

export default antiSlopHoboPlugin;
