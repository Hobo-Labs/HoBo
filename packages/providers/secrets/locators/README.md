# Provider secret locators

Import `parseSecretRef` from `@hobo/secrets-locators` to validate a locator against the shipped store schemes. To supply your own store, call `parseSecretRef(ref, schemes)` from `@hobo/manifest-bindings` with a map from accepted scheme names to their support for a fragment selector.
