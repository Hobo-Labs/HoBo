import { defineAwsHttpSource } from "@hobo/iac-alchemy/aws/http-source";
import { checkoutApplication } from "./application.js";

export const checkoutSource = defineAwsHttpSource({
	bindle: checkoutApplication,
	applicationName: "web",
	environment: {},
	resolveStores: () => ({}),
	verifyBinding: () => false,
});
