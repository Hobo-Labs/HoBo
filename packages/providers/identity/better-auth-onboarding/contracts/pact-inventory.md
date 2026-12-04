# Onboarding contract verification

`test/issuer-bootstrap-pact.test.ts` decodes the durable event payload in `pacts/issuer-bootstrap.pact.json` and rejects malformed signing-key fingerprints. The host suite exercises session recovery after a process restart.
