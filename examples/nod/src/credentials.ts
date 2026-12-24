export const localCredentials = {
	secrets: {
		NOD_AUTH_TOKEN: "hex",
		NOD_VAULT_KEY: "base64",
		NOD_POSTGRES_PASSWORD: "hex",
	},
	accessSecret: "NOD_AUTH_TOKEN",
} as const;
