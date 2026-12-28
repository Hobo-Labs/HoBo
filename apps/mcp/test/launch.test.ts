import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launchHoboMcp } from "../cli/launch.js";
import { initializeResult } from "../src/handshake.js";

const BUILT_ENTRY = "file:///opt/hobo/dist/bin/hobo-mcp.js";
const initialize = {
	jsonrpc: "2.0",
	id: 1,
	method: "initialize",
	params: { protocolVersion: "2025-11-25" },
};
const answer = {
	jsonrpc: "2.0",
	id: 1,
	result: initializeResult("2025-11-25", true),
};
const line = <T>(message: T) => `${JSON.stringify(message)}\n`;

let host: PassThrough;
let sent: string;
let logged: string;

beforeEach(() => {
	host = new PassThrough();
	sent = "";
	logged = "";
	vi.spyOn(process, "stdin", "get").mockReturnValue(
		Object.assign(host, { fd: 0 as const }) as never,
	);
	vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		sent += String(chunk);
		return true;
	});
	vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
		logged += String(chunk);
		return true;
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("hobo-mcp startup", () => {
	it("offers a supported revision when the client requests a newer protocol", () => {
		expect(initializeResult("2099-01-01", true).protocolVersion).toBe(
			"2025-11-25",
		);
		expect(initializeResult("2025-06-18", false).protocolVersion).toBe(
			"2025-06-18",
		);
	});

	it("answers the handshake before the server loads and drops the server's own answer", async () => {
		const loading = Promise.withResolvers<void>();
		let received = "";
		const exit = launchHoboMcp(BUILT_ENTRY, async () => {
			await loading.promise;
			return {
				async serveHoboMcpOn({ input, output }) {
					received = await text(input);
					const own = line(answer);
					output.write(own.slice(0, 20));
					output.write(`${own.slice(20)}${line({ id: 1, result: {} })}`);
					output.write(line(answer));
					return 0;
				},
			};
		});
		host.write(line(initialize));
		await vi.waitFor(() => expect(sent).toBe(line(answer)));
		expect(sent).toContain("Tool discovery needs no store");

		const rest = `not json\n${line({ ...initialize, id: 2 })}`;
		host.end(rest);
		loading.resolve();
		expect(await exit).toBe(0);
		expect(received).toBe(`${line(initialize)}${rest}`);
		expect(sent).toBe(
			`${line(answer)}${line({ id: 1, result: {} })}${line(answer)}`,
		);
		expect(host.destroyed).toBe(true);
	});

	it.each([
		["the reason", new Error("no such module"), "no such module"],
		["no detail of a thrown value", "a value", "unknown error"],
	])(
		"exits 1 and logs %s when the server cannot load",
		async (_case, thrown, reason) => {
			const exit = await launchHoboMcp(BUILT_ENTRY, () =>
				Promise.reject(thrown),
			);
			expect(exit).toBe(1);
			expect(logged).toBe(`hobo-mcp: the server did not start: ${reason}\n`);
			expect(sent).toBe("");
			expect(host.destroyed).toBe(true);
		},
	);
});
