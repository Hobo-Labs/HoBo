import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createLocalDownLoop,
	localHttpServerRealization,
	localSqliteFilePath,
	localSqliteFileRealization,
	revocableQueueRealization,
} from "@hobo/cloud-local";
import { parseIdempotencyKey, parseQueueName } from "@hobo/core";
import {
	createRuntimeLocalEventStore,
	createRuntimeLocalQueueClock,
} from "@hobo/runtime-local";
import { expect, it } from "vitest";

it("takes down the local engines a host is running and leaves its folder empty", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "hobo-down-"));
	const dbPath = localSqliteFilePath(dataDir, "orders");
	const store = createRuntimeLocalEventStore({ dataDir, dbPath });
	const jobs = revocableQueueRealization(
		"jobs",
		createRuntimeLocalQueueClock().queue,
	);
	const queue = parseQueueName("orders");
	const placeOrder = (key: string) =>
		jobs.handle.enqueue(
			queue,
			{ key },
			{ idempotencyKey: parseIdempotencyKey(key) },
		);
	const server = createServer(async (_request, response) => {
		await store.append("order-1", [{ type: "order.Placed", data: {} }], {
			expectedSeq: 0,
			actor: { kind: "service", id: "orders" },
			tenant: "local",
		});
		await placeOrder("place-1");
		response.end("placed");
	});
	const loop = createLocalDownLoop();
	try {
		loop.register(
			localSqliteFileRealization("orders", dbPath, () => store.close()),
		);
		loop.register(jobs);
		loop.register(localHttpServerRealization("api", server));
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const { port } = server.address() as AddressInfo;
		const url = `http://127.0.0.1:${port}`;
		expect(await (await fetch(url)).text()).toBe("placed");
		expect(await readdir(dataDir)).not.toEqual([]);

		expect(await loop.down()).toMatchObject({
			revoked: [
				"hobo-local--node-http-server--api",
				"hobo-local--in-memory-queue--jobs",
				"hobo-local--sqlite-file--orders",
			],
			remaining: [],
		});
		expect(await readdir(dataDir)).toEqual([]);
		await expect(fetch(url)).rejects.toThrow();
		await expect(placeOrder("place-2")).rejects.toThrow("was revoked");
	} finally {
		server.close();
		await rm(dataDir, { recursive: true, force: true });
	}
});
