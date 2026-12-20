import { request as httpsRequest } from "node:https";
import type { HttpTransport } from "./support/transport.ts";

export const emulator: HttpTransport = (call) =>
	new Promise((resolve, reject) => {
		const forwarded = httpsRequest(call.url, { method: call.method }, (reply) =>
			resolve({ status: reply.statusCode ?? 0, headers: {}, body: "" }),
		);
		forwarded.on("error", reject);
		forwarded.end();
	});

export const routed = {
	fetch: (input: string) =>
		fetch(input.replace("https://api.github.com", "http://127.0.0.1:8080")),
};
