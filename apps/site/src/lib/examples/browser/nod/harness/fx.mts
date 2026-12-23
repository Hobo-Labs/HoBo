import { createFx } from "@ai-sdk/harness-fx";
import { serveHarness } from "./serve.mjs";

const fx = createFx();
await serveHarness("fx", () => fx);
