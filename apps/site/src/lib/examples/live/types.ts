import type { JsonValue } from "../../json-inspect.js";
export const apps = ["todo", "hello", "agent", "workerd", "native"] as const;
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
export type Provider = "cloudflare" | "netlify";

export interface Copy {
	id: string;
	kind: Workload;
	provider: Provider;
	expiresAt: string;
	verified: boolean;
	encrypted?: boolean;
	url?: string;
	error?: string;
}

export function trustedURL(raw: string, provider: Provider, claim: boolean) {
	const url = new URL(raw);
	const valid = claim
		? url.hostname ===
			(provider === "cloudflare" ? "dash.cloudflare.com" : "app.netlify.com")
		: url.hostname.endsWith(
				provider === "cloudflare" ? ".workers.dev" : ".netlify.app",
			);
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
