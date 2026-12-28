import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { guardLoopbackRequests } from "@hobo/core/loopback";
import { ownerDeviceView } from "./owner-device-view.js";
import { phonePage } from "./relay-phone-view.js";

const digest = (value: string) =>
	createHash("sha256").update(value).digest("hex");
const minute = 60_000;

export function phoneAccess(now = Date.now) {
	type Browser = { name: string; expires: number };
	const pending = new Map<string, Browser>();
	let approved: Browser | undefined;
	function prune() {
		for (const [key, item] of pending)
			if (item.expires <= now()) pending.delete(key);
	}
	return {
		enroll() {
			prune();
			if (approved || pending.size >= 32) return;
			const token = randomBytes(32).toString("hex");
			const name = "Phone-" + randomBytes(6).toString("hex").toUpperCase();
			pending.set(digest(token), { name, expires: now() + 10 * minute });
			return token;
		},
		pending() {
			prune();
			return approved ? [] : Array.from(pending.values(), (row) => row.name);
		},
		approve(name: string) {
			prune();
			if (approved) return false;
			const matches = Array.from(pending).filter(
				([, item]) => item.name === name,
			);
			const match = matches[0];
			if (matches.length !== 1 || !match) return false;
			const [key, item] = match;
			approved = item;
			item.expires = now() + 40 * minute;
			pending.clear();
			pending.set(key, item);
			return true;
		},
		check(token: string) {
			prune();
			const row = pending.get(digest(token));
			if (!row) return { stage: approved ? "closed" : "new" };
			return {
				stage: row === approved ? "approved" : "waiting",
				name: row.name,
			};
		},
	};
}

export type PhoneSession = {
	path: string;
	expires: number;
	code: string;
	exchange: (packet: Buffer) => Promise<{ status: number; body: string }>;
};
export function phoneServer({
	origin,
	access,
	open,
	revision,
}: {
	origin: string;
	access: ReturnType<typeof phoneAccess>;
	open: () => Promise<PhoneSession | undefined>;
	revision: string;
}) {
	if (
		!/^https:\/\/sb-[a-z0-9-]+\.vercel\.run$/.test(origin) ||
		!/^([a-f0-9]{40})$/.test(revision)
	)
		throw new Error("Verified sandbox and release required");
	const host = new URL(origin).host;
	let opened = false;
	let device: Omit<PhoneSession, "code"> | undefined;
	return createServer(
		{ requestTimeout: 10000, headersTimeout: 6000 },
		guardLoopbackRequests(
			async (req, res) => {
				const nonce = randomBytes(20).toString("base64");
				res.setHeader("Cache-Control", "private, no-store");
				res.setHeader("Referrer-Policy", "no-referrer");
				res.setHeader("X-Content-Type-Options", "nosniff");
				res.setHeader("X-Frame-Options", "DENY");
				res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
				res.setHeader(
					"Content-Security-Policy",
					"default-src 'none'; script-src 'nonce-" +
						nonce +
						"'; style-src 'nonce-" +
						nonce +
						"'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
				);
				const end = (status = 403, body = "", mime = "application/json") => {
					res
						.writeHead(status, { "content-type": mime + "; charset=utf-8" })
						.end(body);
				};
				try {
					const h = req.headersDistinct;
					const single = (key: string, val: string) =>
						h[key]?.length === 1 && h[key][0] === val;
					if (
						!single("host", host) ||
						!single("x-forwarded-proto", "https") ||
						(h["x-forwarded-host"] && !single("x-forwarded-host", host))
					)
						return end(421);
					const path = req.url;
					if (req.method === "GET" && path === "/")
						return end(200, phonePage(nonce, revision), "text/html");
					const cookie =
						req.headers.cookie
							?.split(/;\s*/)
							.filter((x) => x.startsWith("__Host-hobo=")) ?? [];
					if (cookie.length > 1) return end();
					const token = cookie[0]?.slice("__Host-hobo=".length) ?? "";
					const current = access.check(token);
					if (req.method === "GET" && path === "/state")
						return end(
							200,
							JSON.stringify(opened ? { stage: "closed" } : current),
						);
					if (
						req.method === "GET" &&
						device &&
						path === device.path &&
						current.stage === "approved"
					)
						return end(
							200,
							ownerDeviceView(nonce, device.expires, "approved-phone"),
							"text/html",
						);
					if (
						req.method !== "POST" ||
						!single("origin", origin) ||
						!single("sec-fetch-site", "same-origin") ||
						!single("content-type", "application/json")
					)
						return end();
					if (path === "/request" && !opened) {
						if (current.stage === "new") {
							const fresh = access.enroll();
							if (!fresh) return end(429);
							res.setHeader(
								"set-cookie",
								"__Host-hobo=" +
									fresh +
									"; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=Strict",
							);
						}
						return end(
							200,
							JSON.stringify(
								current.stage === "new" ? { stage: "waiting" } : current,
							),
						);
					}
					if (current.stage !== "approved") return end();
					if (path === "/open" && !opened) {
						opened = true;
						const session = await open();
						if (
							!session ||
							!/^\/[A-Za-z0-9_-]{87}$/.test(session.path) ||
							!/^[A-F0-9]{10}$/.test(session.code)
						)
							return end(410);
						device = {
							path: session.path,
							expires: session.expires,
							exchange: session.exchange,
						};
						return end(
							200,
							JSON.stringify({
								target: session.path + "#code=" + session.code,
							}),
						);
					}
					if (path === "/exchange" && device) {
						let size = 0;
						const bytes: Buffer[] = [];
						for await (const chunk of req) {
							if (!Buffer.isBuffer(chunk)) return end(413);
							size += chunk.length;
							if (size > 98304) return end(413);
							bytes.push(chunk);
						}
						const reply = await device.exchange(Buffer.concat(bytes));
						return end(reply.status, reply.body, "text/plain");
					}
					return end();
				} catch {
					return end(503);
				}
			},
			() => origin,
		),
	);
}
