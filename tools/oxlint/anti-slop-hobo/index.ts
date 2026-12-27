import { eslintCompatPlugin } from "@oxlint/plugins";
import { noAmbientAiProviderKeyRule } from "./rules/no-ambient-ai-provider-key.ts";
import { noCompileIntoDistInTestRule } from "./rules/no-compile-into-dist-in-test.ts";
import { noDirectDeploymentRecordReadRule } from "./rules/no-direct-deployment-record-read.ts";
import { noEnvironmentCredentialRule } from "./rules/no-environment-credential.ts";
import { noFailOpenDecisionRule } from "./rules/no-fail-open-decision.ts";
import { noHandleClearedBeforeRevokeRule } from "./rules/no-handle-cleared-before-revoke.ts";
import { noHandmadeProviderFakeRule } from "./rules/no-handmade-provider-fake.ts";
import { noInteractivePackageManagerSpawnRule } from "./rules/no-interactive-package-manager-spawn.ts";
import { noLifoGlobalRestoreRule } from "./rules/no-lifo-global-restore.ts";
import { noNotFoundAsRevokedRule } from "./rules/no-not-found-as-revoked.ts";
import { noProviderDoubleWithoutPactRule } from "./rules/no-provider-double-without-pact.ts";
import { noRawMcpHandshakeNameRule } from "./rules/no-raw-mcp-handshake-name.ts";
import { noRealTimeRaceInTestRule } from "./rules/no-real-time-race-in-test.ts";
import { noRecencyCorrelatedResultRule } from "./rules/no-recency-correlated-result.ts";
import { noTaggedDigestImageRule } from "./rules/no-tagged-digest-image.ts";
import { noUnboundedModuleCacheRule } from "./rules/no-unbounded-module-cache.ts";
import { noUnguardedFreshnessRule } from "./rules/no-unguarded-freshness.ts";
import { noUnstrippedHeaderForwardRule } from "./rules/no-unstripped-header-forward.ts";
import { requireIsolatedGitFixtureRule } from "./rules/require-isolated-git-fixture.ts";
import { requireLoopbackGuardRule } from "./rules/require-loopback-guard.ts";
import { requireProcessGroupGuardRule } from "./rules/require-process-group-guard.ts";

const antiSlopHoboPlugin = eslintCompatPlugin({
	meta: { name: "anti-slop-hobo" },
	rules: {
		"no-direct-deployment-record-read": noDirectDeploymentRecordReadRule,
		"no-compile-into-dist-in-test": noCompileIntoDistInTestRule,
		"no-ambient-ai-provider-key": noAmbientAiProviderKeyRule,
		"no-environment-credential": noEnvironmentCredentialRule,
		"no-fail-open-decision": noFailOpenDecisionRule,
		"no-handle-cleared-before-revoke": noHandleClearedBeforeRevokeRule,
		"no-handmade-provider-fake": noHandmadeProviderFakeRule,
		"no-interactive-package-manager-spawn":
			noInteractivePackageManagerSpawnRule,
		"no-lifo-global-restore": noLifoGlobalRestoreRule,
		"no-not-found-as-revoked": noNotFoundAsRevokedRule,
		"no-raw-mcp-handshake-name": noRawMcpHandshakeNameRule,
		"no-real-time-race-in-test": noRealTimeRaceInTestRule,
		"no-recency-correlated-result": noRecencyCorrelatedResultRule,
		"no-provider-double-without-pact": noProviderDoubleWithoutPactRule,
		"no-tagged-digest-image": noTaggedDigestImageRule,
		"no-unbounded-module-cache": noUnboundedModuleCacheRule,
		"no-unguarded-freshness": noUnguardedFreshnessRule,
		"require-isolated-git-fixture": requireIsolatedGitFixtureRule,
		"require-loopback-guard": requireLoopbackGuardRule,
		"no-unstripped-header-forward": noUnstrippedHeaderForwardRule,
		"require-process-group-guard": requireProcessGroupGuardRule,
	},
});

export default antiSlopHoboPlugin;
