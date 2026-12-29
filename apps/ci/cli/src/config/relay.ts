import { relayConfig as baseConfig } from "@hobo/ci/project";
import { config, env, secret } from "@hobo-labs/sdk";

export * from "@hobo/ci/project";
export { default } from "@hobo/ci/project";

export const relayConfig = config({
	...baseConfig.fields,
	HOBO_CI_GITHUB_APP_ID: env.string().docs("An existing GitHub App's id."),
	HOBO_CI_GITHUB_APP_CLIENT_ID: env
		.string()
		.docs("That App's OAuth client id, for browser installation."),
	HOBO_CI_GITHUB_APP_PRIVATE_KEY: secret
		.string()
		.docs("An existing GitHub App's private key."),
	HOBO_CI_WEBHOOK_SECRET: secret
		.string()
		.docs("An existing GitHub App's webhook secret."),
	HOBO_CI_GITHUB_APP_CLIENT_SECRET: secret
		.string()
		.docs("That App's OAuth client secret."),
});
