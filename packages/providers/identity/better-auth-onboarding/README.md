# Better Auth workspace onboarding

Import the onboarding model from `@hobo/identity-better-auth-onboarding/domain`. `AuthWorkspace` records the owner’s signing-key locator, verifies its fingerprint through `OwnerVaultPort`, and asks `BetterAuthIssuerPort` to apply issuer migrations. The bootstrap saga invalidates cached vault access if provisioning fails.

`AuthSession` records expiry and revocation and checks the signing-key fingerprint before another box can resume a session. `CurrentAuthActor` and `AuthSessionMiddleware` enforce owner isolation.

Import `createAuthOnboardingSqliteLayer` from `@hobo/identity-better-auth-onboarding/host/sqlite` for durable local state. The `/host` entry point also supplies in-memory and Rivet hosts and the signed session middleware. Existing onboarding stores use the same event and saga identifiers.
