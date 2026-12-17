import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { isJsonObject } from "../../../../apps/cli/dist/json.js";
import {
	type RelayRecovery,
	type RelayResult,
	recoverRelay,
} from "./adapter.mts";
import { broker, fields } from "./forms.mts";
import { observe } from "./observe.mts";
import { journal, recovery } from "./recover.mts";

const types: Record<string, string> = {
	js: "text/javascript",
	css: "text/css",
	svg: "image/svg+xml",
	webp: "image/webp",
	woff2: "font/woff2",
};
export function service(options: {
	host: string;
	cwd: string;
	revision: string;
	record: string;
	inspect?: typeof observe;
	adapter?: (input: RelayRecovery) => Promise<RelayResult>;
}) {
	const { host, cwd, revision, record } = options;
	if (!/^[a-z0-9-]+--[1-9][0-9]{0,4}--preview\.chatgpt\.site$/.test(host))
		throw new Error("Private preview host required");
	const origin = "https://" + host;
	const controller = new AbortController();
	const forms = broker(revision, controller.signal);
	const task = recovery({
		revision,
		inspect: options.inspect ?? observe,
		log: journal(record),
		run: async (mode, signal, beforeMutation) => {
			try {
				return await (options.adapter ?? recoverRelay)({
					cwd,
					revision,
					signal,
					mode,
					beforeMutation,
					request: async (method, params) => {
						const reply = await forms.request(method, params);
						if (
							mode === "deploy" &&
							isJsonObject(reply) &&
							reply.action === "accept" &&
							isJsonObject(reply.content) &&
							reply.content.approved === true
						)
							task.progress("deploying");
						return reply;
					},
				});
			} finally {
				if (mode !== "probe") forms.close();
			}
		},
	});
	const dist = resolve(import.meta.dirname, "../dist");
	const assets = new Map(
		readdirSync(dist).map((file) => [
			"/" + file,
			{
				type: types[file.split(".").pop() ?? ""],
				content: readFileSync(resolve(dist, file)),
			},
		]),
	);
	const local = randomBytes(32).toString("hex");
	const headers = {
		"cache-control": "private, no-store, max-age=0",
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
		"cross-origin-resource-policy": "same-origin",
		vary: "Sec-Fetch-Dest",
	};
	let retryAfter = 0;
	const http = createServer(
		{ requestTimeout: 15000, headersTimeout: 8000 },
		async (req, res) => {
			const end = (status: number, data?: object) =>
				res
					.writeHead(status, { ...headers, "content-type": "application/json" })
					.end(data ? JSON.stringify(data) : "");
			try {
				const h = req.headersDistinct,
					forwarded = h["x-forwarded-host"],
					scheme = h["x-forwarded-proto"],
					url = req.url ?? "";
				if (
					h.host?.length !== 1 ||
					(forwarded
						? forwarded.length !== 1 || forwarded[0] !== host
						: h.host[0] !== host) ||
					(scheme && (scheme.length !== 1 || scheme[0] !== "https"))
				)
					return end(421);
				if (req.method === "GET") {
					const path = url.split("?")[0] ?? "";
					if (path === "/" || path === "/open") {
						const frame =
							path === "/" &&
							["iframe", "frame"].includes(req.headers["sec-fetch-dest"] ?? "");
						const parents = frame
							? "https://chatgpt.com https://*.chatgpt.com https://chat.openai.com https://*.openai.com"
							: "'none'";
						const csp =
							"default-src 'none'; img-src 'self' data:; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors " +
							parents;
						return res
							.writeHead(200, {
								...headers,
								"cross-origin-resource-policy": "cross-origin",
								"content-type": "text/html;charset=utf-8",
								"content-security-policy": csp,
							})
							.end(
								'<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>CI relay · Private setup</title><link rel="stylesheet" href="/app.css"><body><main id="root" data-channel="' +
									(frame ? local : "external") +
									'">Checking the CI relay…</main><script src="/app.js" type="module"></script></body></html>',
							);
					}
					const asset = assets.get(url);
					if (asset?.type)
						return res
							.writeHead(200, { ...headers, "content-type": asset.type })
							.end(asset.content);
					return end(path === "/favicon.ico" ? 204 : 404);
				}
				if (
					req.method !== "POST" ||
					!["/state", "/check", "/exchange"].includes(url)
				)
					return end(404);
				if (
					h.origin?.length !== 1 ||
					h.origin[0] !== origin ||
					h["content-type"]?.length !== 1 ||
					h["content-type"][0] !== "application/json" ||
					h["x-relay-request"]?.length !== 1 ||
					(h["sec-fetch-site"] &&
						req.headers["sec-fetch-site"] !== "same-origin")
				)
					return end(403);
				const channel = h["x-relay-request"][0];
				if (channel !== local && channel !== "external") return end(409);
				let size = 0;
				const chunks: Buffer[] = [];
				for await (const chunk of req) {
					size += chunk.length;
					if (size > 70000) return end(413);
					chunks.push(chunk);
				}
				const body: unknown = JSON.parse(
					Buffer.concat(chunks).toString("utf8"),
				);
				if (!isJsonObject(body)) return end(400);
				if (url === "/exchange") {
					const reply = forms.exchange(body);
					return reply ? end(200, { reply }) : end(410);
				}
				if (Object.keys(body).length) return end(400);
				if (url === "/check" && Date.now() >= retryAfter) {
					retryAfter = Date.now() + 3000;
					void task.check(true);
				}
				const view = task.view();
				return end(200, {
					...view,
					fields: fields(view.pending),
					channel: forms.state(channel === local),
				});
			} catch {
				return end(400);
			}
		},
	);
	const timer = setInterval(() => {
		forms.tick();
		void task.check();
	}, 1000);
	http.once("close", () => {
		clearInterval(timer);
		task.close();
		controller.abort();
	});
	http.once("listening", () => {
		void task.check();
	});
	return http;
}
if (import.meta.main) {
	const [cwd, revision, record] = process.argv.slice(2);
	if (!cwd || !revision || !record)
		throw new Error(
			"Expected relay checkout, pinned SHA and private journal path",
		);
	service({
		cwd,
		revision,
		record,
		host: process.env.CODEX_PREVIEW_HOST ?? "",
	}).listen(Number(process.env.PORT), "0.0.0.0");
}
