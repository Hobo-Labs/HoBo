import { createServer } from "node:http";
import { pipeline } from "node:stream/promises";
import { guardLoopbackRequests } from "@hobo/core/loopback";
import type { Settings } from "../config/index.js";
import { gateway } from "./gateway.js";

export function gatewayServer(config: Settings, port?: number) {
	const handle = gateway(config);
	const server = createServer(
		guardLoopbackRequests(async (req, res) => {
			const abort = new AbortController();
			res.once("close", () => abort.abort());
			res.setHeader("cache-control", "no-store");
			try {
				const chunks: Buffer[] = [];
				let size = 0;
				for await (const chunk of req) {
					size += chunk.length;
					if (size > 1048576) {
						res.writeHead(413).end();
						return;
					}
					chunks.push(chunk);
				}
				const request = new Request("http://localhost" + (req.url ?? "/"), {
					method: req.method ?? "GET",
					headers: {
						authorization:
							req.headers.authorization ??
							(req.headers["x-api-key"]
								? "Bearer " + String(req.headers["x-api-key"])
								: ""),
						"anthropic-version": String(
							req.headers["anthropic-version"] ?? "2023-06-01",
						),
					},
					body: req.method === "POST" ? Buffer.concat(chunks) : null,
					signal: abort.signal,
				});
				const result = await handle(request);
				res.writeHead(result.status, Object.fromEntries(result.headers));
				if (result.body) await pipeline(result.body, res);
				else res.end();
			} catch {
				if (!res.headersSent) res.writeHead(400);
				res.end();
			}
		}),
	);
	server.once("close", handle.close);
	if (port !== undefined) server.listen(port, "127.0.0.1");
	return server;
}
