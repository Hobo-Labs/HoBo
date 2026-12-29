import { mkdtempSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, it } from "vitest";

import { applyEgressToProcess } from "../../src/index.js";
import { startForwardProxy } from "../support/remote-owner.js";

const previous = getGlobalDispatcher();
const open: { close: () => Promise<void> }[] = [];
afterEach(async () => {
	setGlobalDispatcher(previous);
	await Promise.all(open.splice(0).map((server) => server.close()));
});

describe("SPEC process egress: every fetch in the process honours the proxy", () => {
	it("a plain global fetch goes through the proxy the environment requires", async () => {
		const proxy = await startForwardProxy({});
		open.push(proxy);
		const target = createServer((socket) => socket.destroy());
		await new Promise<void>((resolve) =>
			target.listen(0, "127.0.0.1", resolve),
		);
		open.push({
			close: () =>
				new Promise<void>((resolve) => target.close(() => resolve())),
		});
		const { port } = target.address() as AddressInfo;
		applyEgressToProcess({ HTTPS_PROXY: proxy.url(), NO_PROXY: "" });
		await fetch(`https://127.0.0.1:${port}/api/v1/database`, {
			method: "POST",
		}).catch(() => undefined);
		expect(proxy.seen).toContain(`CONNECT 127.0.0.1:${port}`);
	});

	it.each([
		["127.0.0.0/8", "127.0.0.1", "direct"],
		["example.com, 127.0.0.1/32", "127.0.0.1", "direct"],
		["fd00::/8", "[fd12::1]", "direct"],
		["127.0.0.1", "127.0.0.1", "direct"],
		["*", "127.0.0.1", "direct"],
		["10.0.0.0/8", "127.0.0.1", "proxy"],
		["fd00::/8", "[fe80::1]", "proxy"],
		["127.0.0.0/8,::/0", "localhost", "proxy"],
		["::/0", "127.0.0.1", "proxy"],
		["127.0.0.0/33,127.0.0.0/x,/8,::/129", "127.0.0.1", "proxy"],
	])("NO_PROXY=%s sends a request for %s %s", async (noProxy, host, route) => {
		const proxy = await startForwardProxy({});
		open.push(proxy);
		let direct = 0;
		const target = createServer((socket) => {
			direct++;
			socket.destroy();
		});
		await new Promise<void>((resolve) =>
			target.listen(0, "127.0.0.1", resolve),
		);
		open.push({
			close: () =>
				new Promise<void>((resolve) => target.close(() => resolve())),
		});
		const { port } = target.address() as AddressInfo;
		applyEgressToProcess({ HTTPS_PROXY: proxy.url(), NO_PROXY: noProxy });
		for (const scheme of ["http", "https"])
			await fetch(`${scheme}://${host}:${port}/`, {
				signal: AbortSignal.timeout(2_000),
			}).catch(() => undefined);
		expect(proxy.seen).toHaveLength(route === "proxy" ? 2 : 0);
		if (route === "direct" && host === "127.0.0.1") expect(direct).toBe(2);
	});

	it("closing the dispatcher also closes requests that a range sent direct", async () => {
		const proxy = await startForwardProxy({});
		open.push(proxy);
		let reached!: () => void;
		const connected = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const target = createServer((socket) => {
			socket.on("error", () => undefined);
			reached();
		});
		await new Promise<void>((resolve) =>
			target.listen(0, "127.0.0.1", resolve),
		);
		open.push({
			close: () =>
				new Promise<void>((resolve) => target.close(() => resolve())),
		});
		const { port } = target.address() as AddressInfo;
		applyEgressToProcess({
			HTTPS_PROXY: proxy.url(),
			NO_PROXY: "127.0.0.0/8",
		});
		const pending = fetch(`http://127.0.0.1:${port}/`);
		const refused = expect(pending).rejects.toThrow();
		await connected;
		await getGlobalDispatcher().destroy();
		await refused;
	});

	it("leaves the process alone when no proxy and no CA are configured", () => {
		const before = getGlobalDispatcher();
		applyEgressToProcess({});
		expect(getGlobalDispatcher()).toBe(before);
	});

	it("opens the CA bundle only when a request needs it: a bad path fails that request, not the process", async () => {
		const absent = path.join(
			mkdtempSync(path.join(tmpdir(), "hobo-egress-")),
			"absent-ca.pem",
		);
		expect(() =>
			applyEgressToProcess({ NODE_EXTRA_CA_CERTS: absent }),
		).not.toThrow();
		await expect(fetch("https://example.invalid/")).rejects.toThrow();
	});
});
