import { once } from "node:events";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { expect, it } from "vitest";
import { openPostgresTenantBilling } from "../src/index.js";

it("closes promptly after a database never answered the connection", async () => {
	const sockets: Socket[] = [];
	const server = createServer((socket) => sockets.push(socket));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	const connection = openPostgresTenantBilling({
		connectionString: `postgres://postgres@127.0.0.1:${port}/ledger`,
		connectionTimeoutMs: 100,
	});
	try {
		await expect(connection.billing.initialize()).rejects.toThrow();
		await connection.close();
	} finally {
		for (const socket of sockets) socket.destroy();
		server.close();
	}
}, 2_000);
