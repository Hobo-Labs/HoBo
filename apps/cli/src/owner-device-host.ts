import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { parseJsonObject } from "./json.js";
import type { ClientRequest } from "./mcp-store-choice.js";
import { createOwnerDevice } from "./owner-device.js";
import { ownerDeviceView } from "./owner-device-view.js";

export type DeviceNotice = {
	verificationUri: string;
	userCode: string;
	expiresAt: number;
};
export type DeviceOptions = {
	origin: string;
	port: number;
	scope: string;
	announce: (notice: DeviceNotice) => void;
	signal?: AbortSignal;
};
async function read(request: IncomingMessage) {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		if (!Buffer.isBuffer(chunk)) throw new RangeError();
		size += chunk.length;
		if (size > 98304) throw new RangeError();
		chunks.push(chunk);
	}
	return parseJsonObject(Buffer.concat(chunks).toString());
}
export async function withOwnerDevice<T>(
	options: DeviceOptions,
	run: (
		request: ClientRequest,
		signal: AbortSignal,
		progress: (status: string) => void,
	) => Promise<T>,
) {
	const site = new URL(options.origin);
	if (
		site.protocol !== "https:" ||
		`${site.origin}/` !== site.href ||
		site.username ||
		site.password
	)
		throw Error("A private HTTPS origin is required.");
	options.signal?.throwIfAborted();
	const device = createOwnerDevice(options.scope);
	const server = createServer(
		{ requestTimeout: 10000, headersTimeout: 5000 },
		async (req, res) => {
			const nonce = randomBytes(20).toString("base64");
			res.setHeader("cache-control", "no-store");
			res.setHeader("referrer-policy", "no-referrer");
			res.setHeader("x-content-type-options", "nosniff");
			res.setHeader("x-frame-options", "DENY");
			res.setHeader(
				"content-security-policy",
				`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'`,
			);
			try {
				if (req.headers.host === site.host && device.active()) {
					if (req.method === "GET" && req.url === `/${device.fingerprint}`) {
						res
							.writeHead(200, { "content-type": "text/html; charset=utf-8" })
							.end(ownerDeviceView(nonce));
						return;
					}
					if (
						req.method === "POST" &&
						req.url === "/exchange" &&
						req.headers.origin === site.origin &&
						req.headers["content-type"] === "application/json"
					) {
						const reply = device.packet(await read(req));
						if (reply) {
							res.writeHead(200, { "content-type": "text/plain" }).end(reply);
							return;
						}
					}
				}
			} catch {
				res.writeHead(400).end();
				return;
			}
			res.writeHead(403).end();
		},
	);
	const tick = setInterval(device.active, 1000);
	options.signal?.addEventListener("abort", device.close, { once: true });
	try {
		server.listen(options.port, "0.0.0.0");
		await once(server, "listening");
		options.announce({
			verificationUri: `${site.origin}/${device.fingerprint}`,
			userCode: device.code,
			expiresAt: device.expires,
		});
		if (!(await device.paired) || !device.active())
			throw Error("Owner device authorization ended.");
		try {
			const result = await run(device.request, device.signal, device.progress);
			device.progress("Completed");
			return result;
		} catch {
			device.progress("Stopped");
			throw Error("The owner operation did not complete.");
		} finally {
			if (device.active()) await wait(1600);
		}
	} finally {
		clearInterval(tick);
		options.signal?.removeEventListener("abort", device.close);
		device.close();
		server.close();
		server.closeAllConnections();
	}
}
