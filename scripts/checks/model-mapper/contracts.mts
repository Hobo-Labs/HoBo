import type {
	HostedRunnerProvider,
	RunnerStepKey,
} from "../../../packages/internal/providers/ci/gh-actions/data-models/ci_provider_rules.cue";
import type { StoredMachine } from "../../../packages/internal/providers/ci/gh-actions/data-models/machine_worker.cue";
import type { StoredMachine as WireMachine } from "../../../packages/internal/providers/ci/gh-actions/data-models/machine_worker.proto";
import type {
	BackoffMs,
	GhHostedProviderKey,
	GhStepKey,
	NonNegativeCount,
	EpochMs as RelayTime,
	RetryAttempt,
} from "../../../packages/internal/providers/ci/gh-actions/src/domain/ids.js";
import type {
	IssuerBootstrapCompletedPayload,
	ResourceScope,
} from "../../../packages/internal/providers/iac/alchemy/data-models/alchemy_iac.cue";
import type { ResourceScope as WireScope } from "../../../packages/internal/providers/iac/alchemy/data-models/alchemy_iac.proto";
import type { IssuerBootstrapCompletedPayload as WireBootstrap } from "../../../packages/internal/providers/iac/alchemy/data-models/issuer_bootstrap.proto";

import type {
	EpochMs,
	SoakMs,
} from "../../../packages/internal/providers/iac/alchemy/src/domain/cd/ids.js";

type Payload<T> = Omit<T, "$typeName" | "$unknown">;
type Same<A, B> = [A, B, keyof A, keyof B] extends [B, A, keyof B, keyof A]
	? true
	: false;
type Assert<T extends true> = T;
export type DomainContracts = [
	Assert<Same<RetryAttempt, 1 | 2>>,
	Assert<SoakMs extends EpochMs ? false : true>,
	Assert<RelayTime extends BackoffMs ? false : true>,
	Assert<NonNegativeCount extends BackoffMs ? false : true>,
	Assert<Same<ResourceScope, Payload<WireScope>>>,
	Assert<Same<IssuerBootstrapCompletedPayload, Payload<WireBootstrap>>>,
	Assert<Same<StoredMachine, Payload<WireMachine>>>,
	Assert<Same<HostedRunnerProvider, GhHostedProviderKey>>,
	Assert<Same<RunnerStepKey, GhStepKey>>,
];
