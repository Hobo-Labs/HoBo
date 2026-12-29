import type { CeremonySetting } from "@hobo/ui-connect";

export const DEFAULT_VERCEL_REDIRECT_URI =
	"http://127.0.0.1:8792/vercel/callback";

export const CD_SETTINGS: readonly CeremonySetting[] = Object.freeze([
	{
		field: {
			name: "HOBO_CD_VERCEL_INTEGRATION",
			label: "Vercel Integration slug",
			description: "HoBo CD's Integration (vercel.com/integrations/<slug>).",
			kind: "text",
			required: true,
		},
		validate: (value) =>
			/^[a-z0-9-]{1,64}$/u.test(value)
				? undefined
				: "Lowercase letters, digits and dashes.",
	},
	{
		field: {
			name: "HOBO_CD_VERCEL_CLIENT_ID",
			label: "Integration client ID",
			kind: "text",
			required: true,
		},
		validate: (value) =>
			/^oac_[A-Za-z0-9]+$/u.test(value)
				? undefined
				: "An Integration client id starts with oac_.",
	},
	{
		field: {
			name: "HOBO_CD_VERCEL_REDIRECT_URI",
			label: "Integration Redirect URL",
			kind: "url",
			required: false,
		},
		fallback: DEFAULT_VERCEL_REDIRECT_URI,
	},
]);

export const CLIENT_SECRET_SETTING: CeremonySetting = {
	field: {
		name: "HOBO_CD_VERCEL_CLIENT_SECRET",
		label: "Integration client secret",
		description:
			"Written straight to your secret store, once; HoBo reads it from there for each connection.",
		kind: "secret",
		required: true,
	},
};
