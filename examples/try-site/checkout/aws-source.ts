import { defineAwsHttpSource } from "@hobo/yard-aws/http-source";
import { checkoutApplication } from "./application.js";

export const checkoutSource = defineAwsHttpSource({
	bindle: checkoutApplication,
	applicationName: "web",
	environment: {},
	resolveStores: () => ({}),
	verifyBinding: () => false,
});
