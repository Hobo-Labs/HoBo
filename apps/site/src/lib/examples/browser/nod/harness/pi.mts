import { createPi } from "@ai-sdk/harness-pi";
import { serveHarness } from "./serve.mjs";

const pi = createPi();
await serveHarness("pi", () => pi);
