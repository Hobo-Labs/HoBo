import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { LeasedMessage, Queue, QueueName } from "@hobo/core";
import { openSqlite } from "@hobo/core/sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	createLocalDownLoop,
	LOCAL_DEFINITIONS,
	type LocalRealization,
	localHttpServerRealization,
	localSqliteFilePath,
	localSqliteFileRealization,
	revocableQueueRealization,
	revocableWorkerRealization,
} from "../src/index.js";

let directory: string;
const servers: Server[] = [];

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-local-down-"));
});

afterEach(async () => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		server.close();
	}
	await rm(directory, { recursive: true, force: true });
});

async function listening(server: Server): Promise<number> {
	servers.push(server);
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	return (server.address() as AddressInfo).port;
}

function openStore(logicalId: string) {
	const store = openSqlite(localSqliteFilePath(directory, logicalId));
	store.exec(
		"PRAGMA journal_mode=WAL; CREATE TABLE orders (id INTEGER); INSERT INTO orders VALUES (1)",
	);
	return store;
}

function recordingQueue(calls: string[]): Queue {
	const record = (operation: string) => () => {
		calls.push(operation);
		throw new Error(`recorded ${operation}`);
	};
	return {
		enqueue: record("enqueue"),
		dequeue: record("dequeue"),
		handle: record("handle"),
		complete: record("complete"),
		release: record("release"),
		simulateRedelivery: record("simulateRedelivery"),
		signal: record("signal"),
	};
}

function gate() {
	let open = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}

function named(
	physicalName: string,
	revoke: () => Promise<void>,
	present: () => Promise<boolean> = async () => false,
): LocalRealization {
	return {
		physicalName: `hobo-local--in-process-worker--${physicalName}`,
		revoke,
		present,
	};
}

describe("revoking real local resources", () => {
	it("closes an HTTP server together with the connections it still holds", async () => {
		const server = createServer((_request, response) => response.end("ok"));
		const realization = localHttpServerRealization("api", server);
		const port = await listening(server);
		expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe("ok");
		const upgraded = connect(port, "127.0.0.1");
		server.on("upgrade", (_request, socket) =>
			socket.write("HTTP/1.1 101 Switching Protocols\r\n\r\n"),
		);
		upgraded.write(
			"GET / HTTP/1.1\r\nHost: local\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n",
		);
		await new Promise((resolve) => upgraded.once("data", resolve));
		const ended = new Promise((resolve) => upgraded.once("close", resolve));

		const loop = createLocalDownLoop();
		loop.register(realization);
		expect(await loop.down()).toMatchObject({
			revoked: ["hobo-local--node-http-server--api"],
			remaining: [],
		});

		await ended;
		await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toThrow();
	});

	it("closes connections that outlive a server the host already closed", async () => {
		const server = createServer(() => {});
		const realization = localHttpServerRealization("api", server, () => {}, 20);
		const port = await listening(server);
		const client = connect(port, "127.0.0.1");
		const ended = new Promise((resolve) => client.once("close", resolve));
		const accepted = new Promise((resolve) => server.once("request", resolve));
		client.write("GET / HTTP/1.1\r\nHost: local\r\n\r\n");
		await accepted;
		server.close();
		expect(await realization.present()).toBe(true);
		await realization.revoke();
		await ended;
		expect(await realization.present()).toBe(false);
	});

	it("lets an open response finish before it tears the engine down", async () => {
		const { opened: release, open: finish } = gate();
		const order: string[] = [];
		const server = createServer(async (_request, response) => {
			await release;
			order.push("served");
			response.end("ok");
		});
		const realization = localHttpServerRealization("api", server, () => {
			order.push("torn down");
		});
		const port = await listening(server);
		const accepted = new Promise((resolve) => server.once("request", resolve));
		const answer = fetch(`http://127.0.0.1:${port}`).then((response) =>
			response.text(),
		);
		await accepted;
		const revoking = realization.revoke();
		await setImmediate();
		finish();
		expect(await answer).toBe("ok");
		await revoking;
		expect(order).toEqual(["served", "torn down"]);
	});

	it("closes a server whose listen call finishes after it was revoked", async () => {
		const server = createServer();
		servers.push(server);
		const realization = localHttpServerRealization("api", server);
		const closed = new Promise((resolve) => server.once("close", resolve));
		server.listen(0, "localhost");
		await realization.revoke();
		await closed;
		expect(server.listening).toBe(false);
	});

	it("refuses a server that already listens and tears the engine down once", async () => {
		const early = createServer();
		await listening(early);
		expect(() => localHttpServerRealization("api", early)).toThrow(
			"before its server listens",
		);
		let teardowns = 0;
		const realization = localHttpServerRealization(
			"api",
			createServer(),
			() => {
				teardowns += 1;
			},
		);
		await realization.revoke();
		await realization.revoke();
		expect(teardowns).toBe(1);
	});

	it("deletes a SQLite store with its journal files and nothing beside them", async () => {
		const store = openStore("orders");
		openStore("invoices").close();
		expect(await readdir(directory)).toContain(
			"hobo-local--sqlite-file--orders.sqlite-wal",
		);
		const loop = createLocalDownLoop();
		loop.register(
			localSqliteFileRealization(
				"orders",
				localSqliteFilePath(directory, "orders"),
				() => store.close(),
			),
		);
		expect((await loop.down()).remaining).toEqual([]);
		expect(await readdir(directory)).toEqual([
			"hobo-local--sqlite-file--invoices.sqlite",
		]);
	});

	it("deletes a store left behind by a process that crashed", async () => {
		const file = localSqliteFilePath(directory, "orders");
		for (const suffix of ["", "-wal", "-shm", "-journal"])
			await writeFile(`${file}${suffix}`, "");
		const loop = createLocalDownLoop();
		loop.register(
			localSqliteFileRealization(
				"orders",
				localSqliteFilePath(directory, "orders"),
			),
		);
		await loop.down();
		expect(await readdir(directory)).toEqual([]);
	});

	it("refuses a store path that is a symbolic link", async () => {
		const real = join(directory, "real.sqlite");
		const link = join(directory, "link.sqlite");
		await writeFile(real, "");
		await symlink(real, link);
		await expect(
			localSqliteFileRealization("orders", link).revoke(),
		).rejects.toThrow("symbolic link");
		expect(await readdir(directory)).toEqual(["link.sqlite", "real.sqlite"]);
	});

	it("cuts off every operation of a queue, including ones a caller kept", async () => {
		const calls: string[] = [];
		const { handle, ...realization } = revocableQueueRealization(
			"jobs",
			recordingQueue(calls),
		);
		const operations = Object.values(handle) as (() => void)[];
		const attempt = async (operation: () => void) => {
			await operation();
		};
		for (const operation of operations)
			await expect(attempt(operation)).rejects.toThrow("recorded");
		expect(calls).toEqual(Object.keys(handle));

		const loop = createLocalDownLoop();
		loop.register(realization);
		await loop.down();
		for (const operation of operations)
			await expect(attempt(operation)).rejects.toThrow(
				"hobo-local--in-memory-queue--jobs was revoked",
			);
		expect(calls).toHaveLength(7);
	});

	it("stops a queue between two leased messages and waits for the first", async () => {
		const { opened: release, open: finishFirst } = gate();
		const delivered: string[] = [];
		const queue = recordingQueue([]);
		const { handle, ...realization } = revocableQueueRealization("jobs", {
			...queue,
			async handle(_name, handler) {
				for (const messageId of ["first", "second"])
					await handler({ messageId } as LeasedMessage);
				return queue.handle(_name, handler);
			},
		});
		const consuming = handle.handle("jobs" as QueueName, async (message) => {
			delivered.push(message.messageId);
			await release;
		});
		const refused = expect(consuming).rejects.toThrow("was revoked");
		let revoked = false;
		const revoking = realization.revoke().then(() => {
			revoked = true;
		});
		await setImmediate();
		expect(revoked).toBe(false);
		expect(await realization.present()).toBe(true);
		finishFirst();
		await Promise.all([refused, revoking]);
		expect(delivered).toEqual(["first"]);
	});

	it("closes a worker only after the requests it is serving have finished", async () => {
		const { opened: release, open: finish } = gate();
		const order: string[] = [];
		const worker = revocableWorkerRealization(
			"mailer",
			async () => {
				await release;
				order.push("served");
				return new Response("sent");
			},
			() => {
				order.push("closed");
			},
		);
		const serving = worker.handle(new Request("http://mailer.local/"));
		const revoking = worker.revoke();
		await setImmediate();
		finish();
		await Promise.all([serving, revoking]);
		expect(order).toEqual(["served", "closed"]);
	});

	it("retries a failed close and remembers the successful attempt", async () => {
		const loop = createLocalDownLoop();
		let calls = 0;
		const worker = revocableWorkerRealization(
			"mailer",
			() => new Response("ok"),
			() => {
				calls++;
				if (calls === 1) throw new Error("close failed");
			},
		);
		loop.register(worker);
		expect((await loop.down()).remaining).toMatchObject([
			{ physicalName: worker.physicalName, reason: "Error: close failed" },
		]);
		expect((await loop.down()).revoked).toEqual([worker.physicalName]);
		await worker.revoke();
		expect(calls).toBe(2);
	});

	it("shares a teardown even when callers revoke the worker directly", async () => {
		const closing = gate();
		let calls = 0;
		const worker = revocableWorkerRealization(
			"mailer",
			() => new Response("ok"),
			async () => {
				calls++;
				await closing.opened;
			},
		);
		const first = worker.revoke();
		const second = worker.revoke();
		await setImmediate();
		closing.open();
		await Promise.all([first, second]);
		expect(calls).toBe(1);
	});

	it("tracks a request before its handler can revoke the worker", async () => {
		const served = gate();
		const order: string[] = [];
		let stopping: Promise<void> | undefined;
		const worker = revocableWorkerRealization(
			"mailer",
			async () => {
				stopping = worker.revoke();
				await served.opened;
				order.push("served");
				return new Response("ok");
			},
			() => {
				order.push("closed");
			},
		);
		const serving = worker.handle(new Request("http://mailer.local/"));
		await setImmediate();
		served.open();
		await serving;
		await stopping;
		expect(order).toEqual(["served", "closed"]);
	});

	it("claims revocation for exactly the products the loop can revoke", () => {
		const names = [
			localHttpServerRealization("x", createServer()),
			localSqliteFileRealization("x", join(directory, "x.sqlite")),
			revocableQueueRealization("x", recordingQueue([])),
			revocableWorkerRealization("x", () => new Response("ran")),
		].map(({ physicalName }) => physicalName);
		const claimed = LOCAL_DEFINITIONS.filter(
			({ semantics }) => semantics.supportsRevocation,
		).map(
			({ semantics }) =>
				`hobo-local--${semantics.productId.slice("local:".length)}--x`,
		);
		expect(claimed.sort()).toEqual(names.sort());
	});
});

describe("the down loop", () => {
	it("guards the loop before calling the first revoker", async () => {
		const loop = createLocalDownLoop();
		let nested: Promise<unknown> | undefined;
		let calls = 0;
		let refused = false;
		loop.register(
			named("first", async () => {
				calls++;
				if (calls !== 1) return;
				try {
					loop.register(named("late", async () => {}));
				} catch {
					refused = true;
				}
				nested = loop.down();
			}),
		);
		const first = loop.down();
		await first;
		expect(calls).toBe(1);
		expect(nested).toBe(first);
		expect(refused).toBe(true);
	});

	it("does not delete a replacement after a late confirmation", async () => {
		const release = gate();
		const confirmed = gate();
		const loop = createLocalDownLoop(20);
		const file = localSqliteFilePath(directory, "orders");
		await writeFile(file, "original");
		const original = localSqliteFileRealization(
			"orders",
			file,
			() => release.opened,
		);
		loop.register({
			...original,
			async present() {
				const present = await original.present();
				confirmed.open();
				return present;
			},
		});
		expect((await loop.down()).remaining).toHaveLength(1);
		release.open();
		await confirmed.opened;
		await writeFile(file, "replacement");
		expect((await loop.down()).revoked).toEqual([original.physicalName]);
		expect(await readFile(file, "utf8")).toBe("replacement");
	});

	it("requires a physical name that can be recorded in the down report", () => {
		const loop = createLocalDownLoop();
		expect(() =>
			loop.register({
				...named("valid", async () => {}),
				physicalName: "invalid",
			}),
		).toThrow();
	});

	it("continues after a rejection without a printable reason", async () => {
		const loop = createLocalDownLoop();
		const fine = named("fine", async () => {});
		loop.register(fine);
		loop.register(named("empty", () => Promise.reject("")));
		loop.register(named("opaque", () => Promise.reject(Object.create(null))));
		const report = await loop.down();
		expect(report.revoked).toEqual([fine.physicalName]);
		expect(report.remaining).toHaveLength(2);
		for (const failure of report.remaining)
			expect(failure.reason.length).toBeGreaterThan(0);
	});

	it("revokes in reverse order, reports what remains and converges on the next run", async () => {
		const file = localSqliteFilePath(directory, "orders");
		const store = openStore("orders");
		await mkdir(`${file}-journal`);
		const order: string[] = [];
		const loop = createLocalDownLoop();
		const worker = revocableWorkerRealization(
			"mailer",
			() => new Response("sent"),
			() => {
				order.push("worker");
			},
		);
		const request = new Request("http://mailer.local/");
		expect(await (await worker.handle(request)).text()).toBe("sent");
		loop.register(worker);
		loop.register(
			localSqliteFileRealization(
				"orders",
				localSqliteFilePath(directory, "orders"),
				() => {
					store.close();
					order.push("store");
				},
			),
		);

		const first = await loop.down();
		expect(order).toEqual(["store", "worker"]);
		await expect(worker.handle(request)).rejects.toThrow("was revoked");
		expect(first.revoked).toEqual(["hobo-local--in-process-worker--mailer"]);
		expect(first.remaining.map(({ physicalName }) => physicalName)).toEqual([
			"hobo-local--sqlite-file--orders",
		]);

		await rm(`${file}-journal`, { recursive: true });
		expect(await loop.down()).toMatchObject({
			revoked: ["hobo-local--sqlite-file--orders"],
			remaining: [],
		});
		expect(await readdir(directory)).toEqual([]);
		expect((await loop.down()).revoked).toEqual([]);
	});

	it("does not report a resource as revoked while it is still there", async () => {
		const loop = createLocalDownLoop();
		loop.register(
			named(
				"stuck",
				async () => {},
				async () => true,
			),
		);
		expect(await loop.down()).toMatchObject({
			revoked: [],
			remaining: [
				{
					physicalName: "hobo-local--in-process-worker--stuck",
					reason: expect.stringContaining("still"),
				},
			],
		});
	});

	it("gives up on a resource that hangs and still revokes the others", async () => {
		const loop = createLocalDownLoop(20);
		loop.register(named("fine", async () => {}));
		loop.register(named("hangs", () => new Promise(() => {})));
		expect(await loop.down()).toMatchObject({
			revoked: ["hobo-local--in-process-worker--fine"],
			remaining: [
				{
					physicalName: "hobo-local--in-process-worker--hangs",
					reason: "Error: not revoked within 20 ms",
				},
			],
		});
	});

	it("joins an attempt that is still running instead of starting another", async () => {
		const { opened: release, open: finish } = gate();
		let closes = 0;
		const loop = createLocalDownLoop(20);
		loop.register(
			localSqliteFileRealization(
				"orders",
				localSqliteFilePath(directory, "orders"),
				async () => {
					closes += 1;
					await release;
				},
			),
		);
		expect((await loop.down()).remaining).toHaveLength(1);
		const second = loop.down();
		finish();
		expect((await second).remaining).toEqual([]);
		expect(closes).toBe(1);
	});

	it("shares one run between callers and refuses registration during it", async () => {
		const loop = createLocalDownLoop();
		let revocations = 0;
		const once = named("once", async () => {
			revocations += 1;
		});
		loop.register(once);
		expect(() => loop.register(once)).toThrow("already registered");
		const runs = [loop.down(), loop.down()];
		expect(() => loop.register(named("late", async () => {}))).toThrow(
			"while down is running",
		);
		await Promise.all(runs);
		expect(revocations).toBe(1);
	});
});
