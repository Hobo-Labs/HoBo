import type { JsonValue } from "../../json-inspect.js";
export const apps = [
	"todo",
	"hello",
	"agent",
	"workerd",
	"native",
	"nod",
] as const;
export type App = (typeof apps)[number];
export type Relay = "gateway" | "sandbox";
export type Workload = App | Relay;
export function isApp(value: JsonValue | undefined): value is App {
	return apps.some((app) => app === value);
}
export function hasList(kind: string) {
	return kind === "agent" || kind === "todo";
}
export function staticSite(kind: Workload) {
	return isApp(kind) && kind !== "workerd";
}
export const appNames = {
	todo: "To-do list",
	hello: "Welcome page",
	agent: "Packing assistant",
	workerd: "Seat booking",
	native: "Camp checklist",
	nod: "Nod",
} as const satisfies Record<App, string>;
export const providers = ["cloudflare", "netlify", "vercel"] as const;
export type Provider = (typeof providers)[number];
type ProviderDetails = {
	label: string;
	claimHost: string;
	siteSuffix: string;
	claimPhrase: string;
	anonymous: boolean;
	pricing: string;
	terms: string;
	privacy: string;
	tokens: string;
};
export const PROVIDERS = {
	cloudflare: {
		label: "Cloudflare",
		claimHost: "dash.cloudflare.com",
		siteSuffix: ".workers.dev",
		claimPhrase: "Claim before",
		anonymous: true,
		pricing: "https://developers.cloudflare.com/workers/platform/pricing/",
		terms: "https://www.cloudflare.com/terms/",
		privacy: "https://www.cloudflare.com/privacypolicy/",
		tokens: "",
	},
	netlify: {
		label: "Netlify",
		claimHost: "app.netlify.com",
		siteSuffix: ".netlify.app",
		claimPhrase: "Claim by about",
		anonymous: true,
		pricing: "https://www.netlify.com/pricing/",
		terms: "https://www.netlify.com/legal/terms-of-use/",
		privacy: "https://www.netlify.com/privacy/",
		tokens: "https://app.netlify.com/user/applications#personal-access-tokens",
	},
	vercel: {
		label: "Vercel",
		claimHost: "vercel.com",
		siteSuffix: ".vercel.app",
		claimPhrase: "",
		anonymous: false,
		pricing: "https://vercel.com/pricing",
		terms: "https://vercel.com/legal/terms",
		privacy: "https://vercel.com/legal/privacy-policy",
		tokens: "https://vercel.com/account/settings/tokens",
	},
} as const satisfies Record<Provider, ProviderDetails>;
export function isProvider(value: JsonValue | undefined): value is Provider {
	return providers.some((provider) => provider === value);
}

export interface Copy {
	id: string;
	kind: Workload;
	provider: Provider;
	expiresAt?: string;
	verified: boolean;
	encrypted?: boolean;
	url?: string;
	error?: string;
}

export function expired({ expiresAt }: Copy) {
	return expiresAt !== undefined && !(Date.parse(expiresAt) > Date.now());
}

export function trustedURL(raw: string, provider: Provider, claim: boolean) {
	const url = new URL(raw);
	const valid = claim
		? url.hostname === PROVIDERS[provider].claimHost
		: url.hostname.endsWith(PROVIDERS[provider].siteSuffix);
	if (
		!valid ||
		url.protocol !== "https:" ||
		url.port ||
		url.username ||
		url.password
	) {
		throw new Error("The provider returned an unexpected address.");
	}
	return url.href;
}
