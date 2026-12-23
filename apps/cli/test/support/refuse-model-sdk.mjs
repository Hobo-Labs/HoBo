import { registerHooks } from "node:module";

const modelSdk =
	/^(?:ai|openai|@ai-sdk\/[^/]+|@anthropic-ai\/[^/]+|@openai\/[^/]+|@google\/genai)(?:\/|$)/u;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (modelSdk.test(specifier))
			throw new Error(`Model SDK requested: ${specifier}`);
		return nextResolve(specifier, context);
	},
});
