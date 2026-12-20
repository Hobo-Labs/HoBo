import { generateKeyPairSync } from "node:crypto";

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
	.privateKey.export({ type: "pkcs8", format: "pem" })
	.toString();
export const ownerApp = {
	HOBO_CI_GITHUB_APP_ID: "123",
	HOBO_CI_GITHUB_APP_PRIVATE_KEY: privateKey,
	HOBO_CI_GITHUB_APP_CLIENT_ID: "fixture-client",
	HOBO_CI_GITHUB_APP_CLIENT_SECRET: "x".repeat(32),
	HOBO_CI_WEBHOOK_SECRET: "y".repeat(32),
};
export const ownerTarget = {
	origin: "https://relay.example.com",
	repository: "example/project",
	project: "fixture-app",
};
export const ownerChecks = {
	target: async () => ownerTarget,
	lookup: async () => ({ appId: "123", clientId: "fixture-client" }),
	verify: async () => ({ installationId: 10, clientId: "fixture-client" }),
};
