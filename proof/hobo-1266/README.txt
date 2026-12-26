HOBO-1266 real-process proof. Kept on this branch only; not for main.

Needs: PostgreSQL 16 on localhost:55432 with TLS and admin role "admin"
whose throwaway password is in PROOF_PG_ADMIN, and PROOF_DIR holding the ca.pem that
signed the server certificate (SAN DNS:localhost).

1. Build: pnpm exec turbo run build --filter=@hobo/cli...
2. Copy stack-7859.mts.txt to apps/cli/test/zz-proof.mts and
   apps/cli/test/support/claimable-neon.ts to apps/cli/test/support/zz-claimable-neon.ts.
   For own-port.mts.txt only the first copy is needed.
3. PROOF_DIR=<dir> PROJECT_DIR=$PWD/examples/hello-bindle \
   WINDOW_JSON='{"windows":[{"name":"proof-freeze","kind":"WINDOW_KIND_FREEZE","startsAt":"2026-12-20T00:00:00Z","endsAt":"2027-01-02T00:00:00Z","timezone":"UTC"}]}' \
   node --import ./scripts/lib/ts-loader.mts apps/cli/test/zz-proof.mts
4. Remove the copies.

Neon, Infisical and Vercel are local HTTPS stand-ins. Nothing reaches Neon.

main-1cdcc08a.mts.txt is the version that passed on main after #7824. It also
needs infisical-stand-in.sh.txt as an executable at $PROOF_DIR/bin/infisical.
