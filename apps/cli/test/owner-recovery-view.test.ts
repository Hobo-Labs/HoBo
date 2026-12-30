import { JSDOM } from "jsdom";
import { expect, it, vi } from "vitest";
import type { JsonObject } from "../src/json.js";
import { ownerDeviceView } from "../src/owner-device-view.js";

const device = "https://github.com/login/device";
const recovery = {
	heading: "Authorize HoBo",
	submit: "Check access",
	links: [{ href: device, label: "Authorize on GitHub" }],
	autocheck: true,
};
function page() {
	const copy = vi.fn(async () => {});
	const html = ownerDeviceView("fixture", Date.now() + 60000).replace(
		"</script>",
		`
 key={};waiting=true;
 document.addEventListener("fixture",event=>render(event.detail,"",Date.now()+60000));
 document.addEventListener("stage",event=>render(null,event.detail,Date.now()+60000));
 document.addEventListener("complete",()=>end("Completed"));
 document.addEventListener("inspectAnswer",()=>document.dispatchEvent(new CustomEvent("result",{detail:outgoing?.answer})));
 </script>`,
	);
	const win = new JSDOM(html, {
		url: "https://owner.example.test/session",
		runScripts: "dangerously",
		beforeParse(w) {
			Object.defineProperty(w, "isSecureContext", { value: true });
			Object.defineProperty(w.navigator, "clipboard", {
				value: { writeText: copy },
			});
		},
	}).window;
	const doc = win.document;
	const submit = doc.querySelector<HTMLButtonElement>(
		"form > .hobo-actions button",
	);
	if (!submit) throw Error("Missing submit");
	let id = 0;
	const show = (params: JsonObject = {}) =>
		doc.dispatchEvent(
			new win.CustomEvent("fixture", {
				detail: {
					id: ++id,
					params: {
						message: "Check access",
						requestedSchema: { properties: {} },
						recovery,
						...params,
					},
				},
			}),
		);
	const leaveAndReturn = () => {
		win.dispatchEvent(new win.Event("blur"));
		win.dispatchEvent(new win.Event("focus"));
	};
	const open = () => {
		const a = doc.querySelector("a");
		if (!a) throw Error("Missing recovery action");
		a.addEventListener("click", (e) => e.preventDefault());
		a.click();
	};
	return { doc, win, copy, show, submit, leaveAndReturn, open };
}
it("confirms a completed owner operation without claiming specific deployment targets", () => {
	const { doc, win } = page();
	try {
		doc.dispatchEvent(new win.Event("complete"));
		const message = doc.querySelector("#message")?.textContent;
		expect(message).toContain("You can close this tab.");
		expect(message).not.toMatch(/preview|production/i);
	} finally {
		win.close();
	}
});
it("keeps one copyable user code separate from trusted destinations", async () => {
	const { doc, win, copy, show, submit } = page();
	try {
		const hrefs = [
			device,
			"https://github.com/apps/hobo-ci/installations/new",
			"https://github.com/organizations/HoBo-Labs/settings/apps/hobo-ci",
			"https://github.com/settings/apps/hobo-ci",
			"https://github.com/settings/apps",
			"https://github.com/settings/installations",
			"https://github.com/organizations/HoBo-Labs/settings/installations",
			"https://github.com/settings/connections/applications/AbC01",
			"https://github.com/settings/apps/authorizations",
			"https://github.com/settings/applications",
			"https://vercel.com/oauth/device",
		];
		const bad = [
			`${device}?code=ABCD-1234`,
			`${device}#fragment`,
			`${device}/../device`,
			"https://github.com.attacker.test/login/device",
			"https://github.com@attacker.test/login/device",
			"http://github.com/login/device",
			"https://github.com/settings/connections/applications/..",
			"https://vercel.com/account/tokens",
			"https://vercel.com/oauth/device?user_code=ABCD-1234",
			"javascript:void(0)",
		];
		show({
			recovery: {
				...recovery,
				code: "ABCD-1234",
				links: [
					null,
					...[...hrefs, ...bad].map((href) => ({ href, label: "Open" })),
				],
			},
		});
		expect(doc.querySelector("h1")?.textContent).toBe(recovery.heading);
		expect(submit.textContent).toBe(recovery.submit);
		const links = Array.from(doc.querySelectorAll("a"));
		expect(links.map((a) => a.href)).toEqual(
			hrefs.map((href) =>
				href === "https://vercel.com/oauth/device"
					? "https://vercel.com/oauth/device?user_code=ABCD-1234"
					: href,
			),
		);
		expect(
			links.every(
				(a) => a.target === "_blank" && a.rel === "noopener noreferrer",
			),
		).toBe(true);
		expect(copy).not.toHaveBeenCalled();
		doc.querySelector<HTMLButtonElement>("section button")?.click();
		await vi.waitFor(() => expect(copy).toHaveBeenCalledWith("ABCD-1234"));
		expect(submit.disabled).toBe(false);
	} finally {
		win.close();
	}
});
it("copies only relay settings for this step and never submits them", async () => {
	const { doc, win, copy, show, submit } = page();
	const homepage = "https://relay.example.com";
	const webhook = `${homepage}/ci/github/webhooks`;
	const appUrls = {
		homepage,
		webhook,
		setup: "https://other.example/setup",
		callbacks: [`${homepage}/oauth/callback?code=private`],
	};
	try {
		show({ ownerApp: true, recovery: { ...recovery, appUrls } });
		const buttons = doc.querySelectorAll<HTMLButtonElement>(
			".hobo-recovery button",
		);
		expect(buttons).toHaveLength(2);
		const button = doc.querySelector<HTMLButtonElement>(
			'button[aria-label="Copy Webhook URL"]',
		);
		expect(button?.type).toBe("button");
		button?.click();
		await vi.waitFor(() => expect(copy).toHaveBeenCalledWith(webhook));
		expect(submit.disabled).toBe(false);
		expect(
			doc.querySelectorAll(".hobo-recovery input, .hobo-recovery a"),
		).toHaveLength(1);
		show();
		button?.click();
		expect(copy).toHaveBeenCalledOnce();
		expect(doc.body.textContent).not.toContain(webhook);
	} finally {
		win.close();
	}
});
it("rechecks once on returning from an explicit external action", () => {
	const { open, show, leaveAndReturn, submit, win } = page();
	try {
		show();
		const count = vi.fn((e: Event) => e.preventDefault());
		submit.addEventListener("click", count);
		leaveAndReturn();
		expect(count).not.toHaveBeenCalled();
		open();
		open();
		expect(count).not.toHaveBeenCalled();
		leaveAndReturn();
		leaveAndReturn();
		expect(count).toHaveBeenCalledTimes(1);
		open();
		show();
		leaveAndReturn();
		expect(count).toHaveBeenCalledTimes(1);
	} finally {
		win.close();
	}
});
it.each([
	{ paused: true, target: "preview", retry: true },
	{ requestedSchema: { properties: { approved: { type: "boolean" } } } },
	{ recovery: { ...recovery, autocheck: false } },
])("never auto-submits a deployment, approval, or manual check", (params) => {
	const { open, show, leaveAndReturn, submit, win } = page();
	try {
		show(params);
		const count = vi.fn((e: Event) => e.preventDefault());
		submit.addEventListener("click", count);
		open();
		leaveAndReturn();
		expect(submit.textContent).toBe(recovery.submit);
		expect(count).not.toHaveBeenCalled();
		submit.click();
		expect(count).toHaveBeenCalledTimes(1);
	} finally {
		win.close();
	}
});
it("reads a local key without exposing its contents in the document, preserves CRLF boundaries and supports retry", async () => {
	const { win, doc, show, submit } = page();
	try {
		const name = "HOBO_CI_GITHUB_APP_PRIVATE_KEY";
		show({
			requestedSchema: {
				properties: {
					[name]: { title: "Private key", type: "string", maxLength: 32768 },
				},
				required: [name],
			},
		});
		const picker = doc.querySelector<HTMLInputElement>('input[type="file"]');
		if (!picker) throw Error("Missing private key chooser");
		const select = (value: string) => {
			Object.defineProperty(picker, "files", {
				value: [{ size: value.length, text: async () => value }],
				configurable: true,
			});
			picker.dispatchEvent(new win.Event("change"));
		};
		select("not a key");
		await vi.waitFor(() =>
			expect(doc.querySelector("#fields")?.textContent).toContain(
				"in PEM format",
			),
		);
		const label = "PRIVATE KEY";
		const pem = [
			`-----BEGIN ${label}-----`,
			"SYNTHETIC",
			`-----END ${label}-----`,
			"",
		].join("\n");
		select(pem.replaceAll("\n", "\r\n"));
		await vi.waitFor(() =>
			expect(doc.querySelector("#fields")?.textContent).toContain(
				"ready for verification",
			),
		);
		expect(doc.body.innerHTML).not.toContain("SYNTHETIC");
		expect(
			doc.querySelector<HTMLInputElement>('input[type="password"]')?.value,
		).not.toContain("SYNTHETIC");
		const answer = vi.fn();
		doc.addEventListener("result", (e) => {
			if (e instanceof win.CustomEvent) answer(e.detail);
		});
		submit.click();
		doc.dispatchEvent(new win.Event("inspectAnswer"));
		expect(answer).toHaveBeenCalledWith({
			action: "accept",
			id: 1,
			content: { [name]: pem },
		});
		expect(win.sessionStorage.length).toBe(0);
	} finally {
		win.close();
	}
});
it.each([
	["recheck", "Recheck saved access", "Start device approval"],
	["options", "Back to access options", "Recheck and save"],
])("offers %s only for the owner", (alternative, label, primary) => {
	const { doc, win, show, submit } = page();
	try {
		const action = {
			alternative,
			submit: primary,
			links: [],
		};
		const recheck = () =>
			Array.from(doc.querySelectorAll("button")).find(
				(b) => b.textContent === label,
			);
		show({ recovery: action });
		expect(recheck()).toBeUndefined();
		show({ ownerApp: true, recovery: action });
		expect(submit.textContent).toBe(primary);
		const answer = vi.fn();
		doc.addEventListener("result", (e) => {
			if (e instanceof win.CustomEvent) answer(e.detail);
		});
		recheck()?.click();
		doc.dispatchEvent(new win.Event("inspectAnswer"));
		expect(answer).toHaveBeenCalledWith({
			id: 2,
			action: "accept",
			content: { ownerAccessMethod: alternative },
		});
	} finally {
		win.close();
	}
});
it("switches methods once without sending partial key input", () => {
	const { doc, win, show } = page();
	try {
		show({
			ownerApp: true,
			recovery: { ...recovery, alternative: "device", autocheck: false },
			requestedSchema: {
				properties: {
					HOBO_CI_GITHUB_APP_PRIVATE_KEY: {
						type: "string",
						title: "Private key",
						maxLength: 32768,
					},
				},
				required: ["HOBO_CI_GITHUB_APP_PRIVATE_KEY"],
			},
		});
		const button = Array.from(doc.querySelectorAll("button")).find((b) =>
			b.textContent?.includes("I enabled Device Flow"),
		);
		const input = doc.querySelector<HTMLInputElement>("input[type=password]");
		if (!input || !button) throw Error("Missing recovery controls");
		input.value = "partial";
		const answer = vi.fn();
		doc.addEventListener("result", (e) => {
			if (e instanceof win.CustomEvent) answer(e.detail);
		});
		button.click();
		expect(button.isConnected).toBe(false);
		button.click();
		doc.dispatchEvent(new win.Event("inspectAnswer"));
		expect(answer).toHaveBeenCalledWith({
			action: "accept",
			id: 1,
			content: { ownerAccessMethod: "device" },
		});
	} finally {
		win.close();
	}
});

it("opens only the selected Bitwarden web vault from a phone and hides cloud links for a private server", () => {
	const { doc, win, show } = page();
	try {
		show({
			recovery: null,
			requestedSchema: {
				properties: {
					BWS_SERVER: {
						type: "string",
						oneOf: [
							{ const: "us", title: "US" },
							{ const: "eu", title: "EU" },
						],
						default: "us",
					},
					BITWARDEN_SERVER_URL: { type: "string" },
				},
			},
		});
		const link = doc.querySelector<HTMLAnchorElement>("#fields a");
		const picker = doc.querySelector<HTMLSelectElement>(
			"select[name=BWS_SERVER]",
		);
		const own = doc.querySelector<HTMLInputElement>(
			"#fields input[type=checkbox]",
		);
		if (!link || !picker || !own) throw Error("Missing vault navigation");
		expect(link.href).toBe(
			"https://vault.bitwarden.com/#/settings/security/security-keys",
		);
		expect(link.target).toBe("_blank");
		expect(link.rel).toContain("noreferrer");
		picker.value = "eu";
		picker.dispatchEvent(new win.Event("change"));
		expect(link.href).toBe(
			"https://vault.bitwarden.eu/#/settings/security/security-keys",
		);
		own.click();
		expect(link.hasAttribute("href")).toBe(false);
		own.click();
		expect(link.hostname).toBe("vault.bitwarden.eu");
	} finally {
		win.close();
	}
});

it("distinguishes post-promotion checks from deployment and offers only an MCP recheck", () => {
	const { win, doc, show, submit } = page();
	try {
		doc.dispatchEvent(
			new win.CustomEvent("stage", { detail: "HoBo · verifying" }),
		);
		expect(doc.querySelector("#heading")?.textContent).toBe(
			"Verifying relay access",
		);
		expect(doc.querySelector("#message")?.textContent).toContain(
			"Production was promoted",
		);
		show({
			message: "Check the production workload grant.",
			recovery: {
				heading: "Verify relay access",
				submit: "Recheck MCP",
				links: [],
			},
		});
		expect(submit.textContent).toBe("Recheck MCP");
		doc.dispatchEvent(
			new win.CustomEvent("stage", {
				detail: "HoBo · refused · HOBO_OWNER_MCP_UNVERIFIED",
			}),
		);
		expect(doc.querySelector("#heading")?.textContent).toBe(
			"Relay access unverified",
		);
		expect(doc.querySelector("#message")?.textContent).toContain(
			"Production was promoted",
		);
		expect(doc.querySelector("#message")?.textContent).not.toContain(
			"No deployment started",
		);
		expect(doc.querySelector("input[type=password]")).toBeNull();
	} finally {
		win.close();
	}
});
