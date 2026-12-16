import type { IncomingMessage, ServerResponse } from "node:http";
import { operationPage } from "./operations-page.js";

type Argument =
	| string
	| number
	| boolean
	| null
	| Argument[]
	| { readonly [key: string]: Argument };
type Handler = (
	input: Argument,
) => Promise<{ readonly status: string; readonly reason?: string }>;
export interface OperationsMount {
	readonly origin?: string;
	resolve(req: IncomingMessage): Promise<Handler | undefined>;
}

function json(
	res: ServerResponse,
	status: number,
	body: Awaited<ReturnType<Handler>>,
) {
	const encoded = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(encoded);
}

async function parse(req: IncomingMessage) {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += bytes.length;
		if (size > 32768) return { oversized: true };
		chunks.push(bytes);
	}
	const body: Argument = JSON.parse(
		new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
	);
	return { body };
}

export async function operationRoute(
	req: IncomingMessage,
	res: ServerResponse,
	mount: OperationsMount | undefined,
) {
	res.setHeader("cache-control", "private, no-store");
	res.setHeader("x-content-type-options", "nosniff");
	res.setHeader("referrer-policy", "no-referrer");
	res.setHeader("cross-origin-resource-policy", "same-origin");
	if (!mount)
		return json(res, 404, { status: "refused", reason: "unsupported" });
	const page = req.url === "/operations";
	if (req.method !== (page ? "GET" : "POST"))
		return json(res, 405, { status: "refused", reason: "method" });
	const denied = { status: "denied", reason: "resource_access" };
	try {
		const origin = new URL(
			mount.origin ?? `http://127.0.0.1:${req.socket.localPort}`,
		);
		if (
			req.headers.host !== origin.host ||
			(req.headers.origin !== undefined &&
				req.headers.origin !== origin.origin) ||
			(!page &&
				req.headers.cookie !== undefined &&
				req.headers.origin !== origin.origin) ||
			(req.headers["sec-fetch-site"] !== undefined &&
				!["none", "same-origin"].includes(req.headers["sec-fetch-site"]))
		)
			return json(res, 403, denied);
		if (page) {
			if (!(await mount.resolve(req))) return json(res, 403, denied);
			return operationPage(res);
		}
		if (
			req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
			"application/json"
		)
			return json(res, 415, { status: "refused", reason: "content_type" });
		const parsed = await parse(req).catch(() => null);
		if (!parsed)
			return json(res, 400, { status: "refused", reason: "invalid" });
		if (!("body" in parsed) || parsed.body === undefined)
			return json(res, 413, { status: "refused", reason: "size" });
		const run = await mount.resolve(req);
		if (!run) return json(res, 403, denied);
		const result = await run(parsed.body);
		const status =
			result.status === "denied"
				? 403
				: result.status === "unavailable"
					? 503
					: result.status === "refused"
						? result.reason === "invalid"
							? 400
							: 409
						: 200;
		return json(res, status, result);
	} catch {
		return json(res, 503, {
			status: "unavailable",
			reason: "refresh_before_retry",
		});
	}
}
