import { ensureFormalBuild } from "../../../../scripts/lib/ensure-formal-build.mts";

ensureFormalBuild("@hobo/ci-gh-actions");
ensureFormalBuild("@hobo/data-vercel-blob");

await import("../checks/accounts.mts");
await import("../checks/interleavings.mts");
await import("../checks/labels.mts");
await import("../checks/lifecycle.mts");
await import("../checks/order.mts");
await import("../checks/pairing.mts");
await import("../checks/proof.mts");
await import("../checks/workflows.mts");
