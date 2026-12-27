# `@hobo/cloud-config`

Linked **`wasi:config/store`** provider for HoBo (ADR-0142).

- **Import-optional** — only linked when a component imports config.
- **Memory offline default** — not OpenBao/Vault.
- **value-ref + sensitivity** — not ambient secret env.
- **Not residual secrets** — use `@hobo/identity-core` SecretsPort / optional adapters.

```ts
import {
  createMemoryConfigStore,
  linkConfigStoreIfImported,
} from "@hobo/cloud-config";

const store = linkConfigStoreIfImported({
  imports: ["wasi:config/store@0.2.0"],
});
store?.put("LOG_LEVEL", { value: "info", sensitivity: "public" });
const v = store?.get("LOG_LEVEL");
// { key, value-ref, sensitivity }
```

`contracts/provider-config-boundary.pact.json` records what a component reads through
the linked store: a public entry, a sensitive entry as its reference only, and a key the
store does not hold. `test/config-store-pact.test.ts` replays each one.

## Testing

The package `typecheck` covers every file under `test/`.
