import { createHash, webcrypto } from "node:crypto";
import { JSDOM } from "jsdom";
import { expect, it, vi } from "vitest";
import { ownerDevicePreview } from "../src/owner-device-frame.js";
import { ownerDeviceView } from "../src/owner-device-view.js";

const code = "ABCDEF0123";
const key = "A".repeat(87);
const origin = "https://owner.example.test";
const expires = () => Date.now() + 60000;
function render(html: string, url: string, copy = vi.fn(async () => {})) {
	return new JSDOM(html, {
		url,
		runScripts: "dangerously",
		beforeParse(win) {
			Object.defineProperties(win, {
				isSecureContext: { value: true },
				TextEncoder: { value: TextEncoder },
				TextDecoder: { value: TextDecoder },
				AbortSignal: { value: AbortSignal },
				crypto: { value: webcrypto },
				BroadcastChannel: { value: BroadcastChannel },
			});
			Object.defineProperty(win.navigator, "clipboard", {
				value: { writeText: copy },
			});
		},
	}).window;
}
it.each([
	[code, code],
	[`code=${code}`, code],
	[`code=${code}&code=${code}`, ""],
	["code=bad", ""],
])("scrubs and validates fragment %s", (hash, expected) => {
	const url = `${origin}/${key}`;
	const win = render(
		ownerDeviceView("fixture", expires(), true),
		`${url}#${hash}`,
	);
	try {
		expect(win.location.href).toBe(url);
		expect(win.document.querySelector("input")?.value).toBe(expected);
		expect(win.document.querySelector("button")?.textContent).toBe(
			"Pair browser",
		);
	} finally {
		win.close();
	}
});
it("copies on click and prefills the new tab when a redirect removes its fragment", async () => {
	const copy = vi.fn(async () => {});
	const preview = render(
		ownerDevicePreview(
			"fixture",
			createHash("sha256").update(key).digest("hex"),
			expires(),
		),
		`${origin}/#${key}.${code}`,
		copy,
	);
	try {
		const doc = preview.document;
		await vi.waitFor(() =>
			expect(doc.querySelector("output")?.textContent).toBe(code),
		);
		expect(copy).not.toHaveBeenCalled();
		doc.querySelector("button")?.click();
		expect(copy).toHaveBeenCalledWith(code);
		const url = new URL(doc.querySelector("a")?.href ?? "");
		expect(url.hash).toBe(`#code=${code}`);
		url.hash = "";
		expect(url.searchParams.has("prefill")).toBe(true);
		expect(url.href).not.toContain(code);
		const tab = render(ownerDeviceView("fixture", expires(), true), url.href);
		try {
			await vi.waitFor(() =>
				expect(tab.document.querySelector("input")?.value).toBe(code),
			);
			expect(tab.location.href).toBe(`${origin}/${key}`);
		} finally {
			tab.dispatchEvent(new tab.Event("pagehide"));
			tab.close();
		}
	} finally {
		preview.dispatchEvent(new preview.Event("pagehide"));
		preview.close();
	}
});
it("supports manual copy when both clipboard APIs are unavailable", async () => {
	const copy = vi.fn(async () => {
		throw Error("blocked");
	});
	const win = render(
		ownerDevicePreview(
			"fixture",
			createHash("sha256").update(key).digest("hex"),
			expires(),
		),
		`${origin}/#${key}.${code}`,
		copy,
	);
	try {
		await vi.waitFor(() =>
			expect(win.document.querySelector("output")?.textContent).toBe(code),
		);
		win.document.querySelector("button")?.click();
		await vi.waitFor(() =>
			expect(win.document.querySelector("#copy-status")?.textContent).toContain(
				"manually",
			),
		);
		expect(win.getSelection()?.toString()).toBe(code);
	} finally {
		win.dispatchEvent(new win.Event("pagehide"));
		win.close();
	}
});

it("pairs an approved phone once and reads the next step after a non-retryable intermediary response without repeating an answer", async () => {
	const { createOwnerDevice } = await import("../src/owner-device.js");
	const device = createOwnerDevice("relay");
	const url = `${origin}/${device.fingerprint}`;
	const tab = render(
		ownerDeviceView("fixture", device.expires, "approved-phone"),
		`${url}#code=${device.code}`,
	);
	const prompts = async () => {
		await device.paired;
		await device.request("elicitation/create", {
			mode: "form",
			message: "First",
			requestedSchema: { properties: {} },
		});
		await device.request("elicitation/create", {
			mode: "form",
			message: "Next",
			requestedSchema: { properties: {} },
		});
	};
	const pending = prompts();
	let lost = false;
	let resumed = 0;
	let repeated = 0;
	let dropped = "";
	const submit = tab.document.querySelector("button");
	const message = () => tab.document.querySelector("#message")?.textContent;
	try {
		Object.defineProperty(tab, "fetch", {
			value: async (_url: string, init: RequestInit) => {
				const packet = JSON.parse(String(init.body));
				const reply = device.packet(packet);
				if (packet.seq === 0 && lost) resumed++;
				if (lost && packet.body === dropped) repeated++;
				if (message() === "First" && !lost) {
					lost = true;
					dropped = packet.body;
					return new Response(null, { status: 421 });
				}
				return reply
					? new Response(reply)
					: new Response(null, { status: 403 });
			},
		});
		expect(tab.location.href).toBe(url);
		expect(tab.document.querySelector("[name=pin]")).toBeNull();
		await vi.waitFor(() => expect(message()).toBe("First"), { timeout: 4000 });
		submit?.click();
		await vi.waitFor(() => expect(message()).toBe("Next"), { timeout: 4000 });
		expect(resumed).toBe(1);
		expect(repeated).toBe(0);
	} finally {
		device.close();
		tab.close();
		await pending;
	}
});

it("shows the resource ownership refusal after a successful Bitwarden approval", async () => {
	const { createOwnerDevice } = await import("../src/owner-device.js");
	const device = createOwnerDevice("relay");
	const tab = render(
		ownerDeviceView("fixture", device.expires, true),
		`${origin}/${device.fingerprint}#${device.code}`,
	);
	const refusal = "HOBO_CI_BITWARDEN_OWNERSHIP_UNPROVEN";
	try {
		device.progress("HoBo · refused · " + refusal);
		device.progress("Stopped");
		Object.defineProperty(tab, "fetch", {
			value: async (_url: string, init: RequestInit) =>
				new Response(device.packet(JSON.parse(String(init.body)))),
		});
		tab.document.querySelector("button")?.click();
		await vi.waitFor(() =>
			expect(tab.document.querySelector("aside")?.textContent).toBe(refusal),
		);
		expect(tab.document.querySelector("#heading")?.textContent).toBe(
			"Bitwarden ownership check",
		);
		const message = tab.document.querySelector("#message")?.textContent;
		expect(message).toContain("approved");
		expect(message).toContain("unchanged");
		expect(message).toContain("No deployment started");
		expect(tab.document.querySelector("form")?.hidden).toBe(true);
	} finally {
		device.close();
		tab.close();
	}
});

it.each([
	"",
	"#ABCDEF0123",
	"#code=bad",
	"#code=ABCDEF0123&code=ABCDEF0123",
	"?prefill=x",
])(
	"closes an incomplete approved phone link %s without a code prompt",
	(suffix) => {
		const url = `${origin}/${key}`;
		const tab = render(
			ownerDeviceView("fixture", expires(), "approved-phone"),
			url + suffix,
		);
		try {
			expect(tab.location.href).toBe(url);
			expect(tab.document.querySelector("form")?.hidden).toBe(true);
			expect(tab.document.querySelector("#message")?.textContent).toContain(
				"original",
			);
		} finally {
			tab.close();
		}
	},
);
