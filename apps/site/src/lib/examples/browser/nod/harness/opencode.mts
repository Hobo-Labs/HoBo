import { createOpenCode } from "@ai-sdk/harness-opencode";
import { serveHarness } from "./serve.mjs";

await serveHarness("opencode", ({ tag, model }) =>
	createOpenCode({
		openCodeConfig: {
			providers: { [tag]: { models: { [model]: { name: model } } } },
		},
	}),
);
