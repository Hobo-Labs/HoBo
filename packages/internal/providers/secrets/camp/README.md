# Camp secrets providers

Import a factory from `@hobo/secrets-camp` to use Vault JWT, AWS Secrets Manager or Azure Key Vault. Configure the provider at the application boundary and pass its port to the identity resolver.

```ts
import { createAwsSecretsManagerPort } from "@hobo/secrets-camp";

const secretsPort = createAwsSecretsManagerPort({ region, fetch: signedFetch });
```

The authenticated transport and brokered credentials come from the caller. The fixture path without a transport produces local synthetic material. `createCampSecretsPort` and `createLocalStationSecretsPort` in this package read the existing Camp and Station selections.

## Contracts

- `contracts/pacts/secret-version.pact.json` (hand-authored) records AWS Secrets Manager `GetSecretValue` calls from the [API reference](https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_GetSecretValue.html) and [common errors](https://docs.aws.amazon.com/secretsmanager/latest/apireference/CommonErrors.html): the current and a pinned version of a secret, an `AccessDeniedException` and a `ResourceNotFoundException`. No provider has verified this pact. `test/secret-version-pact.test.ts` drives `createAwsSecretsManagerPort` through `pactBackedTransport` from `@hobo/testing-core` and requires no unmatched request and no fidelity violation; a `PutSecretValue` call, which the pact does not record, is reported as a `header-mismatch`.

## Testing

The package `typecheck` covers every file under `test/`.
