import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { guardLoopbackRequests } from "@hobo/core/loopback";
import { isJsonString, parseJsonObject } from "./json.js";
import type { ClientRequest } from "./mcp-store-choice.js";
import { createOwnerDevice } from "./owner-device.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
	ownerFailure,
} from "./owner-device-failure.js";
import {
	ownerDevicePreview,
	ownerDeviceStartView,
} from "./owner-device-frame.js";
import { ownerDeviceView } from "./owner-device-view.js";

export const desktopListener = {
	localDesktop: true,
	origin: "http://127.0.0.1:0",
	port: 0,
} as const;

export type DeviceNotice = {
	verificationUri: string;
	previewUri?: string;
	userCode: string;
	expiresAt: number;
};
export type DeviceOptions = {
	origin: string;
	port: number;
	scope: string;
	privatePreview?: boolean;
	chatgptPreview?: boolean;
	localDesktop?: boolean;
	browserOpenTimeoutMs?: number;
	invite?: (url: string) => void;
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
	const site = URL.parse(options.origin);
	let origin = site?.origin;
	const local = options.localDesktop === true;
	const privatePreview = options.privatePreview === true;
	const embedded = !local && !privatePreview && options.chatgptPreview === true;
	const preview = privatePreview || options.chatgptPreview === true;
	const validTransport = local
		? Number.isInteger(options.port) &&
			(options.port === 0 || options.port >= 1024) &&
			options.origin === `http://127.0.0.1:${options.port}`
		: site?.protocol === "https:";
	if (
		!site ||
		!validTransport ||
		(!embedded &&
			/(?:^|\.|--)preview\.chatgpt\.site\.?$/u.test(site.hostname)) ||
		`${site.origin}/` !== site.href ||
		site.username ||
		site.password
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_ORIGIN_INVALID");
	checkOwnerSignal(options.signal);
	const invitation = options.invite
		? `/start/${randomBytes(24).toString("base64url")}`
		: undefined;
	const limit = Date.now() + 1800000;
	let active: ReturnType<typeof createOwnerDevice> | undefined;
	let resolveStart: (
		device: ReturnType<typeof createOwnerDevice> | undefined,
	) => void = () => {};
	const started = new Promise<ReturnType<typeof createOwnerDevice> | undefined>(
		(resolve) => {
			resolveStart = resolve;
		},
	);
	let ended = false;
	let browserDeadline: ReturnType<typeof setTimeout> | undefined;
	let browserUnavailable = false;
	function close() {
		clearTimeout(browserDeadline);
		ended = true;
		active?.close();
		resolveStart(undefined);
	}
	function start() {
		clearTimeout(browserDeadline);
		if (ended || active || options.signal?.aborted || Date.now() >= limit) {
			close();
			throw new OwnerDeviceFailure("HOBO_OWNER_PAIRING_CLOSED");
		}
		const device = createOwnerDevice(options.scope);
		active = device;
		const verificationUri = `${origin}/${device.fingerprint}`;
		try {
			const notice: DeviceNotice = {
				verificationUri,
				userCode: device.code,
				expiresAt: device.expires,
			};
			if (preview)
				notice.previewUri =
					origin + "/#" + device.fingerprint + "." + device.code;
			options.announce(notice);
		} catch {
			close();
			throw new OwnerDeviceFailure("HOBO_OWNER_ANNOUNCEMENT_FAILED");
		}
		resolveStart(device);
		return local && preview
			? verificationUri + "#" + device.code
			: verificationUri;
	}
	const server = createServer(
		{ requestTimeout: 10000, headersTimeout: 5000 },
		guardLoopbackRequests(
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
					if (
						req.headers.host === site.host &&
						!ended &&
						invitation &&
						req.url === invitation &&
						!active &&
						Date.now() < limit
					) {
						if (req.method === "GET") {
							clearTimeout(browserDeadline);
							res.setHeader("referrer-policy", "same-origin");
							res.setHeader(
								"content-security-policy",
								`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'`,
							);
							res
								.writeHead(200, { "content-type": "text/html; charset=utf-8" })
								.end(ownerDeviceStartView(nonce, local && preview));
							return;
						}
						if (
							req.method === "POST" &&
							req.headers.origin === site.origin &&
							req.headers["content-type"] ===
								"application/x-www-form-urlencoded"
						) {
							res.writeHead(303, { location: start() }).end();
							return;
						}
					}
					const device = active;
					if (req.headers.host === site.host && device?.active()) {
						if (
							preview &&
							req.method === "GET" &&
							req.url === "/" &&
							Date.now() < device.expires
						) {
							if (embedded) res.removeHeader("x-frame-options");
							res.setHeader(
								"content-security-policy",
								`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-ancestors ${embedded ? "https://chatgpt.com" : "'none'"}; form-action 'none'; base-uri 'none'`,
							);
							res
								.writeHead(200, { "content-type": "text/html; charset=utf-8" })
								.end(
									ownerDevicePreview(
										nonce,
										createHash("sha256")
											.update(device.fingerprint)
											.digest("hex"),
										device.expires,
									),
								);
							return;
						}
						const path = `/${device.fingerprint}`;
						if (
							req.method === "GET" &&
							(req.url === path ||
								(preview &&
									req.url?.startsWith(path) &&
									/^\?prefill=[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
										req.url.slice(path.length),
									)))
						) {
							res
								.writeHead(200, { "content-type": "text/html; charset=utf-8" })
								.end(ownerDeviceView(nonce, device.expires, preview));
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
			() => (local ? undefined : origin),
		),
	);
	const tick = setInterval(() => {
		if (active) active.active();
		else if (Date.now() >= limit) close();
	}, 1000);
	options.signal?.addEventListener("abort", close, { once: true });
	try {
		server.listen(options.port, local ? "127.0.0.1" : "0.0.0.0");
		await once(server, "listening");
		if (local && options.port === 0) {
			const bound = server.address();
			if (
				!bound ||
				isJsonString(bound) ||
				bound.address !== "127.0.0.1" ||
				bound.port < 1024
			)
				throw new OwnerDeviceFailure("HOBO_OWNER_HOST_UNAVAILABLE");
			site.port = String(bound.port);
			origin = site.origin;
		}
		if (ended) throw new OwnerDeviceFailure("HOBO_OWNER_PAIRING_CLOSED");
		if (invitation) {
			if (local && options.browserOpenTimeoutMs !== undefined) {
				browserDeadline = setTimeout(() => {
					browserUnavailable = true;
					close();
				}, options.browserOpenTimeoutMs);
			}
			options.invite?.(site.origin + invitation);
		} else start();
		const device = await started;
		if (browserUnavailable)
			throw new OwnerDeviceFailure("HOBO_OWNER_BROWSER_UNAVAILABLE");
		if (!device) throw new OwnerDeviceFailure("HOBO_OWNER_PAIRING_CLOSED");
		const approved = await device.paired;
		checkOwnerSignal(options.signal);
		if (!approved || !device.active())
			throw new OwnerDeviceFailure("HOBO_OWNER_PAIRING_CLOSED");
		try {
			const result = await run(device.request, device.signal, device.progress);
			device.progress("Completed");
			return result;
		} catch (error) {
			device.progress("Stopped");
			throw ownerFailure(
				error instanceof Error ? error : undefined,
				device.signal.aborted
					? "HOBO_OWNER_CANCELLED"
					: "HOBO_OWNER_OPERATION_FAILED",
			);
		} finally {
			if (device.active()) await wait(1600);
		}
	} catch (error) {
		throw ownerFailure(
			error instanceof Error ? error : undefined,
			options.signal?.aborted
				? "HOBO_OWNER_CANCELLED"
				: "HOBO_OWNER_HOST_UNAVAILABLE",
		);
	} finally {
		clearInterval(tick);
		options.signal?.removeEventListener("abort", close);
		close();
		server.close();
		server.closeAllConnections();
	}
}
