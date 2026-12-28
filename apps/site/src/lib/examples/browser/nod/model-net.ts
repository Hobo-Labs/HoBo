import { modelHost } from "@hobo/ai/models";
import type { NetBackend, NetConnection, NetConnectionEvents } from "unkernel";

export const modelAddress = "198.18.0.10";
const headerLimit = 64 * 1024;
const bodyLimit = 4 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Parsed = { head: string; body: Uint8Array; rest: Uint8Array };

function join(parts: Uint8Array[]) {
	const out = new Uint8Array(
		parts.reduce((size, part) => size + part.length, 0),
	);
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

function headEnd(bytes: Uint8Array) {
	for (let i = 3; i < bytes.length; i++)
		if (
			bytes[i - 3] === 13 &&
			bytes[i - 2] === 10 &&
			bytes[i - 1] === 13 &&
			bytes[i] === 10
		)
			return i + 1;
	return -1;
}

function dechunk(
	bytes: Uint8Array,
): { body: Uint8Array; used: number } | undefined {
	const parts: Uint8Array[] = [];
	let at = 0;
	for (;;) {
		let line = at;
		while (
			line + 1 < bytes.length &&
			!(bytes[line] === 13 && bytes[line + 1] === 10)
		)
			line++;
		if (line + 1 >= bytes.length) return undefined;
		const size = Number.parseInt(
			decoder.decode(bytes.subarray(at, line)).split(";")[0] ?? "",
			16,
		);
		if (!Number.isFinite(size) || size < 0) throw new Error("Bad chunk size");
		at = line + 2;
		if (size === 0) {
			const trailer = headEnd(bytes.subarray(at - 2));
			if (trailer < 0) return undefined;
			return { body: join(parts), used: at - 2 + trailer };
		}
		if (at + size + 2 > bytes.length) return undefined;
		parts.push(bytes.subarray(at, at + size));
		at += size + 2;
	}
}

export function parseRequest(bytes: Uint8Array): Parsed | undefined {
	const end = headEnd(bytes);
	if (end < 0) {
		if (bytes.length > headerLimit) throw new Error("Request head too large");
		return undefined;
	}
	const head = decoder.decode(bytes.subarray(0, end));
	const lines = head.split("\r\n");
	const field = (name: string) =>
		lines
			.slice(1)
			.find((line) => line.toLowerCase().startsWith(`${name}:`))
			?.slice(name.length + 1)
			.trim();
	const after = bytes.subarray(end);
	if (/chunked/i.test(field("transfer-encoding") ?? "")) {
		const chunked = dechunk(after);
		if (!chunked) {
			if (after.length > bodyLimit) throw new Error("Request body too large");
			return undefined;
		}
		return { head, body: chunked.body, rest: after.subarray(chunked.used) };
	}
	const length = Number(field("content-length") ?? 0);
	if (!Number.isSafeInteger(length) || length < 0 || length > bodyLimit)
		throw new Error("Bad content length");
	if (after.length < length) return undefined;
	return {
		head,
		body: after.subarray(0, length),
		rest: after.subarray(length),
	};
}

export function toRequest(parsed: Parsed, signal: AbortSignal): Request {
	const [start = "", ...fields] = parsed.head.split("\r\n");
	const [method = "GET", target = "/"] = start.split(" ");
	const headers = new Headers();
	for (const line of fields) {
		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		const name = line.slice(0, colon).trim().toLowerCase();
		if (
			[
				"host",
				"connection",
				"content-length",
				"transfer-encoding",
				"keep-alive",
			].includes(name)
		)
			continue;
		headers.append(name, line.slice(colon + 1).trim());
	}
	const path = target.startsWith("/") ? target : new URL(target).pathname;
	const init: RequestInit = { method, headers, signal };
	if (method !== "GET" && method !== "HEAD") init.body = parsed.body.slice();
	return new Request(`http://${modelHost}${path}`, init);
}

function statusLine(status: number, text: string) {
	return `HTTP/1.1 ${status} ${text || "OK"}\r\n`;
}

const quietLimitMs = 20_000;
const stillWorking = encoder.encode("HTTP/1.1 102 Processing\r\n\r\n");
const comment = encoder.encode(": still working\n\n");
const eventEnd = /\n\r?\n$/u;

async function whileQuiet<T>(task: Promise<T>, beat: () => void) {
	const timer = setInterval(beat, quietLimitMs);
	try {
		return await task;
	} finally {
		clearInterval(timer);
	}
}

async function respond(response: Response, write: (bytes: Uint8Array) => void) {
	let head = statusLine(response.status, response.statusText);
	response.headers.forEach((value, name) => {
		if (!["connection", "content-length", "transfer-encoding"].includes(name))
			head += `${name}: ${value}\r\n`;
	});
	head += "connection: close\r\ntransfer-encoding: chunked\r\n\r\n";
	write(encoder.encode(head));
	const chunk = (piece: Uint8Array) => {
		write(encoder.encode(`${piece.length.toString(16)}\r\n`));
		write(piece);
		write(encoder.encode("\r\n"));
	};
	const events = response.headers
		.get("content-type")
		?.startsWith("text/event-stream");
	let betweenEvents = events;
	const beat = () => {
		if (betweenEvents) chunk(comment);
	};
	const reader = response.body?.getReader();
	while (reader) {
		const { done, value } = await whileQuiet(reader.read(), beat);
		if (done) break;
		if (!value.length) continue;
		chunk(value);
		betweenEvents =
			events && eventEnd.test(new TextDecoder().decode(value.slice(-3)));
	}
	write(encoder.encode("0\r\n\r\n"));
}

export function modelBackend(
	answer: (request: Request) => Promise<Response>,
): NetBackend {
	return {
		async lookup(name) {
			if (name.toLowerCase() === modelHost) return [modelAddress];
			throw Object.assign(
				new Error(`${name} is not reachable from this Linux`),
				{ code: "ENOTFOUND" },
			);
		},
		connect(addr, events: NetConnectionEvents): NetConnection {
			const aborted = new AbortController();
			let closed = false;
			const close = (error: Error | null) => {
				if (closed) return;
				closed = true;
				aborted.abort();
				events.onClose(error);
			};
			const refused = addr.host !== modelAddress || addr.port !== 80;
			const received: Uint8Array[] = [];
			let busy = false;
			const connection: NetConnection = {
				buffered: 0,
				write(data) {
					if (closed || busy) return;
					received.push(data.slice());
					let parsed: Parsed | undefined;
					try {
						parsed = parseRequest(join(received));
					} catch {
						events.onData(
							encoder.encode(
								`${statusLine(400, "Bad Request")}connection: close\r\ncontent-length: 0\r\n\r\n`,
							),
						);
						events.onEnd();
						close(null);
						return;
					}
					if (!parsed) return;
					busy = true;
					const send = (bytes: Uint8Array) => {
						if (!closed) events.onData(bytes);
					};
					whileQuiet(answer(toRequest(parsed, aborted.signal)), () =>
						send(stillWorking),
					)
						.catch(() =>
							Response.json(
								{ error: { message: "The in-tab model failed" } },
								{ status: 500 },
							),
						)
						.then((response) => respond(response, send))
						.catch(() => undefined)
						.finally(() => {
							if (closed) return;
							events.onEnd();
							close(null);
						});
				},
				end() {},
				destroy() {
					close(null);
				},
				pause() {},
				resume() {},
			};
			queueMicrotask(() => {
				if (refused)
					close(
						Object.assign(new Error("Connection refused"), {
							code: "ECONNREFUSED",
						}),
					);
				else events.onConnect();
			});
			return connection;
		},
	};
}
