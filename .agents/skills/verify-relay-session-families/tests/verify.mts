import { ensureFormalBuild } from "../../../../scripts/lib/ensure-formal-build.mts";

ensureFormalBuild("@hobo/ci-gh-actions");
ensureFormalBuild("@hobo/data-kv");

await import("../checks/families.mts");
