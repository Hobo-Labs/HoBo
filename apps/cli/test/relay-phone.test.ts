import { once } from "node:events";
import { request } from "node:http";
import { JSDOM } from "jsdom";
import { expect, it, vi } from "vitest";
import { isJsonString } from "../src/json.js";
import { phoneAccess, phoneServer } from "../src/relay-phone.js";
import { phonePage } from "../src/relay-phone-view.js";

const origin = "https://sb-example.vercel.run";

it("requires a private decision for the same browser before any owner operation", async () => {
	const access = phoneAccess();
	const open = vi.fn(async () => undefined);
	const server = phoneServer({
		origin,
		access,
		open,
		revision: "a".repeat(40),
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const address = server.address();
		if (!address || isJsonString(address)) throw Error();
		const { port } = address;
		function send(path: string, cookie = "", site = origin) {
			return new Promise<{
				status: number | undefined;
				session: string;
				body: string;
			}>((resolve, reject) => {
				const req = request(
					{
						host: "127.0.0.1",
						port,
						path,
						method: path === "/state" ? "GET" : "POST",
						headers: {
							host: new URL(origin).host,
							origin: site,
							"sec-fetch-site": "same-origin",
							"x-forwarded-proto": "https",
							cookie,
							"content-type": "application/json",
						},
					},
					(res) => {
						let body = "";
						res.on("data", (chunk) => {
							body += chunk;
						});
						res.on("end", () =>
							resolve({
								status: res.statusCode,
								session: res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "",
								body,
							}),
						);
					},
				);
				req.on("error", reject);
				req.end();
			});
		}
		expect(
			(await send("/request", "", "https://elsewhere.invalid")).status,
		).toBe(403);
		expect((await send("/open")).status).toBe(403);
		const first = await send("/request");
		const second = await send("/request");
		expect(first.session).toMatch(/^__Host-hobo=/);
		expect(second.session).not.toBe(first.session);
		const [label, other] = access.pending();
		if (!label || !other) throw Error();
		expect((await send("/state", first.session)).body).toContain(label);
		expect((await send("/open", first.session)).status).toBe(403);
		expect((await send("/approve", first.session)).status).toBe(403);
		expect(access.approve(label)).toBe(true);
		expect(access.approve(other)).toBe(false);
		expect((await send("/open", second.session)).status).toBe(403);
		expect((await send("/open", "__Host-hobo=" + label)).status).toBe(403);
		expect(
			(await send("/open", first.session, "https://elsewhere.invalid")).status,
		).toBe(403);
		expect(open).not.toHaveBeenCalled();
		await Promise.all([
			send("/open", first.session),
			send("/open", first.session),
		]);
		expect(open).toHaveBeenCalledTimes(1);
	} finally {
		server.close();
		server.closeAllConnections();
	}
});
it("never promotes a stale phone request", () => {
	let now = 0;
	const access = phoneAccess(() => now);
	access.enroll();
	const [id] = access.pending();
	if (!id) throw Error();
	now = 11 * 60 * 1000;
	expect(access.approve(id)).toBe(false);
	expect(access.pending()).toEqual([]);
});

it("opens only the visible, confirmed phone once even when the open reply is lost", async () => {
	let stage = "new",
		hidden = false;
	const opened = vi.fn();
	const win = new JSDOM(phonePage("fixture", "a".repeat(40)), {
		url: origin,
		runScripts: "dangerously",
		beforeParse(win) {
			Object.defineProperty(win.document, "hidden", { get: () => hidden });
			Object.defineProperty(win, "fetch", {
				value: async (path: string, init: RequestInit) => {
					if (path === "/open") {
						opened(init.method);
						throw Error();
					}
					if (path === "/request") stage = "waiting";
					return Response.json({ stage });
				},
			});
		},
	}).window;
	const change = () =>
		win.document.dispatchEvent(new win.Event("visibilitychange"));
	try {
		const button = win.document.querySelector("button");
		await vi.waitFor(() => expect(button?.disabled).toBe(false));
		button?.click();
		await vi.waitFor(() => expect(button?.textContent).toContain("Waiting"));
		expect(opened).not.toHaveBeenCalled();
		stage = "approved";
		hidden = true;
		change();
		expect(opened).not.toHaveBeenCalled();
		hidden = false;
		change();
		change();
		await vi.waitFor(() => expect(opened).toHaveBeenCalledWith("POST"));
		change();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(opened).toHaveBeenCalledOnce();
		expect(button?.disabled).toBe(true);
	} finally {
		win.close();
	}
});
