import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { CiPlanEndpoint } from "../../src/plan-endpoint.js";

export async function servePlanEndpoint(endpoint: CiPlanEndpoint) {
	let losing = 0;
	const server = createServer(async (incoming, outgoing) => {
		const chunks: Buffer[] = [];
		for await (const chunk of incoming) chunks.push(chunk);
		const answer = await endpoint({
			method: incoming.method ?? "",
			path: incoming.url ?? "",
			authorization: incoming.headers.authorization,
			body: Buffer.concat(chunks).toString("utf8"),
		});
		if (losing > 0) {
			losing -= 1;
			incoming.socket.destroy();
			return;
		}
		outgoing
			.writeHead(answer.status, { "content-type": "application/json" })
			.end(answer.body);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return {
		origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		loseNextReply() {
			losing += 1;
		},
		async close() {
			server.closeAllConnections();
			server.close();
			await once(server, "close");
		},
	};
}
