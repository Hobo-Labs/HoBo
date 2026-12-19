import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createContext, Script } from "node:vm";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, expect, it } from "vitest";
import { appInstallationPage } from "../src/onboarding-pages.js";

const ORIGIN = "https://ci.example.test";
const ACCOUNT_BEARER = "account-bearer-of-at-least-32-characters";
const PACT_FILE = new URL(
	"../contracts/app-installation-page.pact.json",
	import.meta.url,
);
const PACT = parsePactDocument(
	JSON.parse(readFileSync(PACT_FILE, "utf8")),
	PACT_FILE.pathname,
);
const AUTHORIZE_URL =
	"https://github.com/login/oauth/authorize?client_id=Iv1.0000000000000000&redirect_uri=https%3A%2F%2Fci.example.test%2Fci%2Fapp-registration%2Foauth%2Fcallback&state=state-0000&code_challenge=challenge-0000&code_challenge_method=S256";
const INSTALLATION_URL =
	"https://github.com/apps/hobo-ci/installations/new?state=state-0001";

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const world of worlds.splice(0)) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
	}
});

async function scriptOf(response: Response) {
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(response.headers.get("referrer-policy")).toBe("no-referrer");
	const html = await response.text();
	expect(html).toContain('type="password"');
	expect(html).toContain('method="post"');
	expect(html).not.toMatch(/<input[^>]*name="token"/);
	const style = /<style>([\s\S]+)<\/style>/.exec(html)?.[1];
	if (!style) throw new Error("inline style missing");
	const styleDigest = createHash("sha256").update(style).digest("base64");
	expect(response.headers.get("content-security-policy")).toContain(
		`style-src 'sha256-${styleDigest}'`,
	);
	expect(style).toContain(":focus-visible");
	expect(style).toContain("@media");
	const script = /<script>([\s\S]+)<\/script>/.exec(html)?.[1];
	if (!script) throw new Error("inline script missing");
	const digest = createHash("sha256").update(script).digest("base64");
	expect(response.headers.get("content-security-policy")).toContain(
		`script-src 'sha256-${digest}'`,
	);
	expect(script).not.toMatch(/localStorage|sessionStorage/);
	return script;
}

type Sent = { url: string; init: RequestInit };
type PageFetch = (url: string, init: RequestInit) => Promise<Response>;

async function installationPage(token: string, answer: PageFetch) {
	const script = await scriptOf(appInstallationPage());
	const handlers: Record<string, () => Promise<void>> = {};
	const tokenField = { value: token };
	const connect = {
		addEventListener: (
			_name: string,
			callback: (event: { preventDefault(): void }) => Promise<void>,
		) => {
			handlers.connect = () => callback({ preventDefault() {} });
		},
	};
	const install = {
		addEventListener: (_name: string, callback: () => Promise<void>) => {
			handlers.install = callback;
		},
	};
	const status = { textContent: "" };
	const document = {
		getElementById: (id: string) =>
			id === "connect"
				? connect
				: id === "install"
					? install
					: id === "account-token"
						? tokenField
						: status,
	};
	const assigned: string[] = [];
	const location = {
		href: `${ORIGIN}/ci/app-registration/setup`,
		assign: (url: string) => assigned.push(url),
	};
	const sent: Sent[] = [];
	const fetch: PageFetch = (url, init) => {
		sent.push({ url, init });
		return answer(url, init);
	};
	new Script(script).runInContext(
		createContext({ document, location, URL, JSON, fetch }),
	);
	return { handlers, tokenField, status, assigned, sent };
}

function relayWorld(): PageFetch {
	const world = pactBackedTransport(PACT);
	worlds.push(world);
	return (url, init) => world.fetchImpl(new URL(url, ORIGIN), init);
}

it("sends account credentials only to same-origin authorization, then installs the App GitHub names", async () => {
	const page = await installationPage(ACCOUNT_BEARER, relayWorld());
	await page.handlers.connect?.();
	expect(page.sent[0]?.url).toBe("/ci/app-registration/oauth/start");
	expect(new Headers(page.sent[0]?.init.headers).get("authorization")).toBe(
		`Bearer ${ACCOUNT_BEARER}`,
	);
	expect(page.tokenField.value).toBe("");
	expect(page.assigned).toEqual([AUTHORIZE_URL]);
	await page.handlers.install?.();
	expect(page.sent[1]?.url).toBe("/ci/app-registration/state");
	expect(new Headers(page.sent[1]?.init.headers).has("authorization")).toBe(
		false,
	);
	expect(page.assigned).toEqual([AUTHORIZE_URL, INSTALLATION_URL]);
});

it("refuses an installation address outside GitHub", async () => {
	const page = await installationPage(ACCOUNT_BEARER, async () =>
		Response.json({
			state: "state-0001",
			installationUrl: "https://evil.test/apps/hobo/installations/new?state=s",
		}),
	);
	await page.handlers.install?.();
	expect(page.assigned).toEqual([]);
	expect(page.status.textContent).toBe(
		"Unexpected GitHub installation address.",
	);
});

it("reports an authorization start the relay pact does not record", async () => {
	const world = pactBackedTransport(PACT);
	const page = await installationPage("short", (url, init) =>
		world.fetchImpl(new URL(url, ORIGIN), init),
	);
	await page.handlers.connect?.();
	expect(world.fidelityViolations()).toMatchObject([
		{
			kind: "header-mismatch",
			path: "/ci/app-registration/oauth/start",
		},
	]);
});
