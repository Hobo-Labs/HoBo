import { once } from "node:events";
import { createServer } from "node:http";
import { assert, expect, it } from "vitest";
import { loopbackStatus } from "../src/loopback-status.js";

it("sends the public host over loopback without following a redirect", async () => {
	const hosts: (string | undefined)[] = [];
	await using server = createServer(({ headers }, response) => {
		hosts.push(headers.host);
		response.writeHead(302, { location: "/other" }).end();
	});
	await once(server.listen(0, "127.0.0.1"), "listening");
	const address = server.address();
	assert(address instanceof Object);
	const url = `http://127.0.0.1:${address.port}`;
	expect(await loopbackStatus(url, "nod-1.example.test")).toBe(302);
	expect(await loopbackStatus(url)).toBe(302);
	expect(hosts).toEqual(["nod-1.example.test", `127.0.0.1:${address.port}`]);
});

it("fails when nothing listens", async () => {
	const server = createServer();
	await once(server.listen(0, "127.0.0.1"), "listening");
	const address = server.address();
	assert(address instanceof Object);
	await server[Symbol.asyncDispose]();
	await expect(
		loopbackStatus(`http://127.0.0.1:${address.port}`),
	).rejects.toThrow("ECONNREFUSED");
});
