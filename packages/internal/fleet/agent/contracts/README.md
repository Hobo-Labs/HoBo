# Contracts

This package keeps no Pact file here. `test/contracts/egress-proxy.pact.test.ts`
holds what a job in a sandbox gets from its order's
egress proxy: which hosts it reaches, and that a refused request opens no
connection.
It generates its Pact in a temporary directory on each run and verifies the real
code against it.
