import { createServer, type Server, type ServerResponse } from "node:http";
import { CliError } from "@hobo/cli-shell";
import { guardLoopbackRequests } from "@hobo/core/loopback";
import { isJsonString } from "./json.js";

export type LoopbackHandler = (
	request: Request,
) => Response | Promise<Response>;

const LOOPBACK = "127.0.0.1";
export const LOOPBACK_MAX_BODY_BYTES = 16 * 1024 * 1024;

function plain(res: ServerResponse, status: number, text: string) {
	res.writeHead(status, {
		"content-type": "text/plain; charset=utf-8",
		connection: "close",
	});
	res.end(text);
}

export function loopbackPort(server: Server): number {
	const address = server.address();
	if (address === null || isJsonString(address))
		throw new Error("loopback server has no TCP port");
	return address.port;
}

export function portInUse(port: number): CliError {
	const retry = "Run again with a different --port.";
	return new CliError(
		`Port ${port} is already in use (EADDRINUSE). ${retry}`,
		1,
		"HOBO_CLI_PORT_IN_USE",
		[retry],
	);
}

export async function listenOnLoopback(
	handler: LoopbackHandler,
	port: number,
): Promise<Server> {
	const server = createServer(
		guardLoopbackRequests((req, res) => {
			const host = req.headers.host ?? "";
			const path = req.url ?? "/";
			if (!path.startsWith("/")) {
				plain(res, 400, "bad request target");
				req.resume();
				return;
			}
			const declared = Number(req.headers["content-length"] ?? 0);
			if (declared > LOOPBACK_MAX_BODY_BYTES) {
				plain(res, 413, "request body too large");
				req.destroy();
				return;
			}
			const chunks: Buffer[] = [];
			let size = 0;
			let refused = false;
			req.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > LOOPBACK_MAX_BODY_BYTES) {
					refused = true;
					plain(res, 413, "request body too large");
					req.destroy();
					return;
				}
				chunks.push(chunk);
			});
			req.on("end", () => {
				if (refused) return;
				void (async () => {
					try {
						const headers = new Headers();
						for (const [key, value] of Object.entries(req.headers)) {
							if (isJsonString(value)) headers.set(key, value);
							else if (Array.isArray(value)) headers.set(key, value.join(", "));
						}
						const method = req.method ?? "GET";
						const body = Buffer.concat(chunks);
						const init: RequestInit = { method, headers };
						if (method !== "GET" && method !== "HEAD" && body.length > 0)
							init.body = body;
						const response = await handler(
							new Request(new URL(path, `http://${host}`), init),
						);
						res.setHeaders(response.headers);
						res.writeHead(response.status);
						res.end(Buffer.from(await response.arrayBuffer()));
					} catch {
						if (res.headersSent) res.destroy();
						else plain(res, 500, "internal error");
					}
				})();
			});
		}),
	);
	await new Promise<void>((resolve, reject) => {
		server.once("error", (error: NodeJS.ErrnoException) =>
			reject(error.code === "EADDRINUSE" ? portInUse(port) : error),
		);
		server.listen(port, LOOPBACK, () => resolve());
	});
	return server;
}
