import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listenOnLoopback } from "../src/loopback-server.js";

function send(
	port: number,
	headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = request(
			{ host: "127.0.0.1", port, path: "/ping", method: "GET", headers },
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					body += chunk;
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
			},
		);
		req.on("error", reject);
		req.end();
	});
}

describe("listenOnLoopback", () => {
	let port = 0;
	let close: () => Promise<void>;

	beforeAll(async () => {
		const server = await listenOnLoopback(() => new Response("pong"), 0);
		port = (server.address() as AddressInfo).port;
		close = () => new Promise((done) => server.close(() => done()));
	});

	afterAll(() => close());

	it("names the busy port and the flag that changes it", async () => {
		await expect(
			listenOnLoopback(() => new Response("pong"), port),
		).rejects.toMatchObject({
			code: "HOBO_CLI_PORT_IN_USE",
			message: expect.stringMatching(
				new RegExp(`^Port ${port} is already in use \\(EADDRINUSE\\).*--port`),
			),
		});
	});

	it("answers a loopback Host on its own port", async () => {
		await expect(send(port, { host: `127.0.0.1:${port}` })).resolves.toEqual({
			status: 200,
			body: "pong",
		});
		await expect(send(port, { host: `localhost:${port}` })).resolves.toEqual({
			status: 200,
			body: "pong",
		});
	});

	it("refuses a rebound Host with 421", async () => {
		const answer = await send(port, { host: `attacker.example:${port}` });
		expect(answer.status).toBe(421);
	});

	it("refuses another port with 421", async () => {
		const answer = await send(port, { host: `127.0.0.1:${port + 1}` });
		expect(answer.status).toBe(421);
	});

	it("refuses a cross-site Origin with 403", async () => {
		const answer = await send(port, {
			host: `127.0.0.1:${port}`,
			origin: "http://attacker.example",
		});
		expect(answer.status).toBe(403);
	});

	it("accepts its own loopback Origin", async () => {
		const answer = await send(port, {
			host: `localhost:${port}`,
			origin: `http://localhost:${port}`,
		});
		expect(answer.status).toBe(200);
	});
});
