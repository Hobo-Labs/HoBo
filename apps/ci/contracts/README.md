# CI preparation

[CiPreparation](../core/prepare.ts) supplies the connection operation and the
owner session hooks. The app gives the operation a temporary sign-in vault
and a separate vault for credentials needed during deployment. The selection
must still be current before the app returns the result or retains sign-ins.

[Preparation tests](../test/prepare.test.ts) exercise this boundary in memory.
The [CLI contracts](../cli/contracts/README.md) cover provider requests.
