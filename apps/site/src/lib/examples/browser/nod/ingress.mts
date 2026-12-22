import { readFileSync, renameSync, writeFileSync } from "node:fs";
import {
	createServer,
	type IncomingHttpHeaders,
	type IncomingMessage,
	type OutgoingHttpHeaders,
	request,
	type ServerResponse,
} from "node:http";
import { guardLoopbackRequests } from "@hobo/core/loopback";

type HeaderValue = string | string[] | number;

const dropped = new Set([
	"cookie",
	"host",
	"origin",
	"referer",
	"connection",
	"keep-alive",
	"proxy-connection",
	"transfer-encoding",
	"upgrade",
	"sec-fetch-dest",
	"sec-fetch-mode",
	"sec-fetch-site",
	"sec-fetch-user",
]);

export type CookieJar = Map<string, string>;

export function storeCookie(jar: CookieJar, header: string) {
	const [pair = "", ...attributes] = header.split(";");
	const split = pair.indexOf("=");
	if (split < 1) return;
	const name = pair.slice(0, split).trim();
	const value = pair.slice(split + 1).trim();
	const expired = attributes.some((attribute) => {
		const [key = "", setting = ""] = attribute.split("=");
		const field = key.trim().toLowerCase();
		if (field === "max-age") return Number(setting.trim()) <= 0;
		if (field === "expires") return Date.parse(setting.trim()) <= Date.now();
		return false;
	});
	if (expired || value === "") jar.delete(name);
	else jar.set(name, value);
}

export function cookieHeader(jar: CookieJar) {
	return [...jar].map((pair) => pair.join("=")).join("; ");
}

export function upstreamHeaders(
	headers: IncomingHttpHeaders,
	jar: CookieJar,
	upstream: string,
): OutgoingHttpHeaders {
	const entries: [string, HeaderValue][] = [];
	for (const [name, value] of Object.entries(headers))
		if (!dropped.has(name) && !name.startsWith("x-hobo-") && value)
			entries.push([name, value]);
	entries.push(["host", upstream], ["sec-fetch-site", "same-origin"]);
	if (headers["x-hobo-same-origin"] === "1")
		entries.push(["origin", `http://${upstream}`]);
	if (headers["x-hobo-navigate"] === "1")
		entries.push(
			["sec-fetch-mode", "navigate"],
			["sec-fetch-dest", "document"],
		);
	const cookies = cookieHeader(jar);
	if (cookies) entries.push(["cookie", cookies]);
	return Object.fromEntries(entries);
}

function frameable(policy: string) {
	return policy.replace(/frame-ancestors\s+'none'/gi, "frame-ancestors 'self'");
}

function inApp(location: string, upstream: string) {
	const origin = `http://${upstream}`;
	return location.startsWith(`${origin}/`)
		? location.slice(origin.length)
		: location;
}

export function downstreamHeaders(
	headers: IncomingHttpHeaders,
	jar: CookieJar,
	upstream: string,
): OutgoingHttpHeaders {
	const entries: [string, HeaderValue][] = [];
	for (const [name, value] of Object.entries(headers)) {
		if (value === undefined || name === "x-frame-options") continue;
		const lines = [value].flat().map(String);
		if (name === "set-cookie") for (const line of lines) storeCookie(jar, line);
		else if (name === "content-security-policy")
			entries.push([name, lines.map(frameable).join(", ")]);
		else if (name === "location")
			entries.push([name, inApp(lines.join(", "), upstream)]);
		else entries.push([name, value]);
	}
	return Object.fromEntries(entries);
}

function loadJar(path: string): CookieJar {
	const jar: CookieJar = new Map();
	let saved = "";
	try {
		saved = readFileSync(path, "utf8");
	} catch {
		return jar;
	}
	for (const pair of saved.split(";")) storeCookie(jar, pair);
	return jar;
}

function saveJar(path: string, staging: string, jar: CookieJar) {
	writeFileSync(staging, cookieHeader(jar), { mode: 0o600 });
	renameSync(staging, path);
}

export function nodIngress(
	jarPath: string,
	stagingPath: string,
	upstreamPort: number,
) {
	const upstream = `127.0.0.1:${upstreamPort}`;
	const jar = loadJar(jarPath);
	return (incoming: IncomingMessage, outgoing: ServerResponse) => {
		const before = cookieHeader(jar);
		const forward = request(
			{
				host: "127.0.0.1",
				port: upstreamPort,
				method: incoming.method,
				path: incoming.url,
				headers: upstreamHeaders(incoming.headers, jar, upstream),
			},
			(reply) => {
				const headers = downstreamHeaders(reply.headers, jar, upstream);
				if (cookieHeader(jar) !== before) saveJar(jarPath, stagingPath, jar);
				outgoing.writeHead(reply.statusCode ?? 502, headers);
				outgoing.flushHeaders();
				reply.pipe(outgoing);
			},
		);
		forward.on("error", () => {
			if (!outgoing.headersSent) outgoing.writeHead(502).end();
			else outgoing.destroy();
		});
		outgoing.on("close", () => forward.destroy());
		incoming.pipe(forward);
	};
}

if (import.meta.main) {
	const [jarPath, stagingPath, listen, upstream] = process.argv.slice(2);
	if (!jarPath || !stagingPath || !listen || !upstream)
		throw new Error(
			"Pass the cookie jar path, its staging path, the ingress port and Nod's port.",
		);
	const server = createServer(
		guardLoopbackRequests(nodIngress(jarPath, stagingPath, Number(upstream))),
	);
	server.listen(Number(listen), "127.0.0.1");
}
