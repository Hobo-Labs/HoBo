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
