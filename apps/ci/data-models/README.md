# CI data models

[Owner jobs](../core/owner-channel.ts) describe the states a caller can observe
while waiting for an owner. [Prepared store writes](../core/secret-stores.ts)
distinguish an already completed operation from one that needs a write lock.
Both are in-process contracts.

The [CLI models](../cli/data-models/) describe provider connection records.
The [Station models](../platform/data-models/) describe runner configuration.

[RelayConfigService](config_service.proto) describes the config service
capabilities required by the Bindle. Its [constraints](config_service.cue)
require read-only access via workload identity and a positive refresh period.
The declaration carries no deployment values.
