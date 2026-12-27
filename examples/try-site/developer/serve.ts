import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { guardLoopbackRequests } from "@hobo/core/loopback";
import type { Handler } from "./example.js";

const largestBody = 16_384;

export class PortInUse extends Error {}

async function readBody(message: IncomingMessage) {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of message as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > largestBody) return undefined;
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

export async function serveApi(handler: Handler, port: number) {
	const server = createServer(
		guardLoopbackRequests(async (message, response) => {
			const { method = "GET", url = "/", headers } = message;
			try {
				const body = await readBody(message);
				if (!body) {
					response.writeHead(413, { connection: "close" }).end();
					return;
				}
				const answer = await handler(
					new Request(new URL(url, "http://127.0.0.1"), {
						method,
						headers: { "content-type": headers["content-type"] ?? "" },
						...(method === "POST" && { body }),
					}),
				);
				response
					.writeHead(answer.status, Object.fromEntries(answer.headers))
					.end(Buffer.from(await answer.arrayBuffer()));
			} catch {
				response.writeHead(400).end();
			}
		}),
	);
	server.listen(port, "127.0.0.1");
	await once(server, "listening").catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "EADDRINUSE") throw error;
		throw new PortInUse(
			`Port ${port} is already in use. Stop the program that uses it, then try again.`,
		);
	});
	const address = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${address.port}`,
		async [Symbol.asyncDispose]() {
			server.closeAllConnections();
			server.close();
			await once(server, "close");
		},
	};
}
