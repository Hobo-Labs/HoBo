import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHoboCli, parseArgv } from "@hobo/commands";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HostingHostRefusal } from "../src/hosting-host.js";
import {
	createServeControlCommand,
	type ServeControlCommandDeps,
} from "../src/serve-control-command.js";
import { type NamedFlags, parsedInput } from "./support/parsed-input.js";

const temps: string[] = [];

afterEach(() => {
	for (const dir of temps.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-serve-control-"));
	temps.push(dir);
	return dir;
}

async function serve(
	args: readonly string[],
	options: {
		readonly flags?: NamedFlags;
		readonly env?: NodeJS.ProcessEnv;
		readonly hoboHome?: string;
		readonly port?: number;
		readonly host?: string;
	} = {},
) {
	const lines: string[] = [];
	const { flags = {}, hoboHome, env = {}, port = 0, ...deps } = options;
	const command = createServeControlCommand({
		...deps,
		hoboHome: hoboHome ?? home(),
		env,
		once: true,
		log: (line) => lines.push(line),
		port,
	});
	const result = await command.run(parsedInput("serve", args, flags) as never);
	return { result, lines };
}

describe("the command module", () => {
	it("declares itself implemented", () => {
		expect(createServeControlCommand().implemented).toBe(true);
	});
});

describe("target selection", () => {
	it("does not downgrade the release host to an unauthenticated simulation", async () => {
		const { result, lines } = await serve(["cd"], {
			env: { HOBO_CD_RELEASE_HOST: "enabled" },
			flags: { simulate: true },
		});
		expect(result).toMatchObject({
			ok: false,
			code: "cd-operator-host-refused",
		});
		expect(lines).toEqual([]);
	});
	it("reports why the hosted host did not start", async () => {
		const command = createServeControlCommand({
			hoboHome: home(),
			env: {},
			serveHosting: () =>
				Promise.reject(new HostingHostRefusal("no token", "Add the token.")),
		});
		expect(
			await command.run(parsedInput("serve", ["hosting"], {}) as never),
		).toMatchObject({
			ok: false,
			code: "hosting-host-refused",
			message: "hobo serve hosting: no token",
			remediation: ["Add the token."],
		});
	});
	it("serves the control plane", async () => {
		const { result } = await serve(["control"]);
		expect(result.ok).toBe(true);
	});

	it("defaults to control when no target is given", async () => {
		const { result } = await serve([]);
		expect(result.ok).toBe(true);
	});

	it("refuses an unknown target", async () => {
		const { result } = await serve(["dashboard"]);
		expect(result.ok).toBe(false);
	});

	it("names the target it did not recognise", async () => {
		const { result } = await serve(["dashboard"]);
		expect(String(result.message)).toContain("dashboard");
	});

	it("lists the supported targets when refusing", async () => {
		const { result } = await serve(["dashboard"]);
		expect(String(result.message)).toContain("supported: control");
	});

	it("prints a usage line an operator can copy", async () => {
		const { result } = await serve(["dashboard"]);
		expect(String(result.data?.usage)).toContain("hobo serve control");
	});

	it("does not bind anything when it refuses", async () => {
		const { lines } = await serve(["dashboard"]);
		expect(lines).toEqual([]);
	});
});

describe("the startup line", () => {
	it("prints the url the operator should open", async () => {
		const { lines } = await serve(["control"]);
		expect(lines[0]).toMatch(/hobo serve control: http:\/\/127\.0\.0\.1:\d+/u);
	});

	it("prints the home it is serving", async () => {
		const dir = home();
		const { lines } = await serve(["control"], { hoboHome: dir });
		expect(lines[0]).toContain(`HOBO_HOME=${dir}`);
	});

	it("advertises the yard and stream routes", async () => {
		const { lines } = await serve(["control"]);
		for (const route of ["/v1/yard/snapshot", "/v1/yard/stream"]) {
			expect(lines[0]).toContain(route);
		}
	});
});

describe("bind result", () => {
	it("returns the bound url", async () => {
		const { result } = await serve(["control"]);
		expect(String(result.data?.url)).toContain("http://");
	});

	it("returns the port that was actually bound, not the one requested", async () => {
		const { result } = await serve(["control"]);
		expect(result.data?.port).toBeGreaterThan(0);
	});

	it("returns the home so a caller can confirm the yard", async () => {
		const dir = home();
		const { result } = await serve(["control"], { hoboHome: dir });
		expect(result.data?.hoboHome).toBe(dir);
	});

	it("says it bound rather than that it is serving", async () => {
		const { result } = await serve(["control"]);
		expect(String(result.message)).toContain("bound");
	});
});

describe("port resolution", () => {
	it("says when another program uses the port", async () => {
		const other = createServer();
		await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
		const { port } = other.address() as AddressInfo;
		try {
			await expect(serve(["control"], { port })).rejects.toMatchObject({
				code: "HOBO_CLI_PORT_IN_USE",
				message: `Port ${port} is already in use (EADDRINUSE). Run again with a different --port.`,
			});
		} finally {
			other.close();
		}
	});

	it("takes a numeric port flag", async () => {
		const { result } = await serve(["control"], {
			port: undefined,
			flags: { port: 0 },
		});
		expect(result.ok).toBe(true);
	});

	it("accepts a port given as a string", async () => {
		const { result } = await serve(["control"], {
			port: undefined,
			flags: { port: "0" },
		});
		expect(result.ok).toBe(true);
	});

	it("falls back to the environment when no flag is given", async () => {
		const { result } = await serve(["control"], {
			port: undefined,
			env: { HOBO_CONTROL_PORT: "0" },
		});
		expect(result.ok).toBe(true);
	});

	it("prefers the flag over the environment", async () => {
		const { result } = await serve(["control"], {
			port: undefined,
			flags: { port: 0 },
			env: { HOBO_CONTROL_PORT: "65000" },
		});
		expect(result.data?.port).not.toBe(65_000);
	});

	it("prefers the injected dependency over both", async () => {
		const { result } = await serve(["control"], {
			port: 0,
			flags: { port: 65_001 },
			env: { HOBO_CONTROL_PORT: "65002" },
		});
		expect(result.data?.port).not.toBe(65_001);
	});
});

describe("host resolution", () => {
	it("binds loopback by default", async () => {
		const { lines } = await serve(["control"]);
		expect(lines[0]).toContain("127.0.0.1");
	});

	it("takes an explicit host flag", async () => {
		const { result } = await serve(["control"], {
			flags: { host: "localhost" },
		});
		expect(result.ok).toBe(true);
	});
});

describe("home resolution", () => {
	it("prefers the injected dependency", async () => {
		const dir = home();
		const { result } = await serve(["control"], {
			hoboHome: dir,
			flags: { home: "/nonexistent/elsewhere" },
			env: { HOBO_HOME: "/nonexistent/env" },
		});
		expect(result.data?.hoboHome).toBe(dir);
	});

	it("falls back to the --home flag", async () => {
		const dir = home();
		const command = createServeControlCommand({
			env: {},
			port: 0,
			once: true,
			log: () => {},
		});
		const result = await command.run({
			args: ["control"],
			flags: { home: dir },
		} as never);
		expect(result.data?.hoboHome).toBe(dir);
	});

	it("reads release records from HOBO_HOME, where `hobo broker release` writes", async () => {
		const env = { HOBO_HOME: home() };
		const dir = home();
		const serveCd = vi.fn<NonNullable<ServeControlCommandDeps["serveCd"]>>(
			async () => ({
				ok: false,
				code: "fixture",
				message: "fixture",
				remediation: [],
			}),
		);
		const command = createServeControlCommand({ env, serveCd, log: () => {} });
		await command.run(parsedInput("serve", ["cd"], { home: dir }) as never);
		expect(serveCd).toHaveBeenCalledWith(
			expect.objectContaining({ hoboHome: dir, releaseHome: env.HOBO_HOME }),
		);
	});

	it("ignores an empty --home rather than treating it as a path", async () => {
		const dir = home();
		const command = createServeControlCommand({
			env: { HOBO_HOME: dir },
			port: 0,
			once: true,
			log: () => {},
		});
		const result = await command.run({
			args: ["control"],
			flags: { home: "" },
		} as never);
		expect(result.data?.hoboHome).toBe(dir);
	});

	it("falls back to the environment when no flag is given", async () => {
		const dir = home();
		const command = createServeControlCommand({
			env: { HOBO_HOME: dir },
			port: 0,
			once: true,
			log: () => {},
		});
		const result = await command.run({
			args: ["control"],
			flags: {},
		} as never);
		expect(result.data?.hoboHome).toBe(dir);
	});
});

describe("ambient defaults", () => {
	it("reads the real process environment when none is injected", async () => {
		const previous = process.env.HOBO_CONTROL_PORT;
		process.env.HOBO_CONTROL_PORT = "0";
		try {
			const lines: string[] = [];
			const command = createServeControlCommand({
				hoboHome: home(),
				once: true,
				log: (line) => lines.push(line),
			});
			await command.run({ args: ["control"], flags: {} } as never);
			expect(lines[0]).toContain("http://127.0.0.1:");
		} finally {
			if (previous === undefined) delete process.env.HOBO_CONTROL_PORT;
			else process.env.HOBO_CONTROL_PORT = previous;
		}
	});

	it("logs to stderr when no logger is injected", async () => {
		const original = console.error;
		const seen: unknown[] = [];
		console.error = (...args: unknown[]) => {
			seen.push(args[0]);
		};
		try {
			await createServeControlCommand({
				hoboHome: home(),
				env: {},
				port: 0,
				once: true,
			}).run({ args: ["control"], flags: {} } as never);
		} finally {
			console.error = original;
		}
		expect(String(seen[0])).toContain("hobo serve control:");
	});
});

describe("hobo serve cd", () => {
	it("binds the simulated runtime the CLI composes itself", async () => {
		const dir = home();
		const { result } = await serve(["cd"], {
			flags: { simulate: true, cwd: dir },
			hoboHome: dir,
		});
		expect(result).toMatchObject({
			ok: true,
			code: "HOBO_SERVE_CD_BOUND",
			data: { simulated: true, hoboHome: dir },
		});
	});

	it("reports why the runtime cannot be composed, with a remedy", async () => {
		const dir = home();
		const { result } = await serve(["cd"], {
			flags: { cwd: dir },
			env: { HOBO_CD_TOPOLOGY: join(dir, "absent-yard.ts") },
			hoboHome: dir,
		});
		expect(result).toMatchObject({ ok: false, status: "refused" });
		expect(result.remediation?.length).toBeGreaterThan(0);
	});

	it("reloads on SIGHUP, survives a refused reload, and closes once on SIGTERM", async () => {
		const lines: string[] = [];
		const reload = vi
			.fn<() => Promise<void>>()
			.mockResolvedValueOnce()
			.mockRejectedValueOnce(new Error("private detail"));
		const close = vi.fn(async () => {});
		const listeners = process.listenerCount("SIGHUP");
		const running = createServeControlCommand({
			hoboHome: home(),
			env: {},
			log: (line) => lines.push(line),
			serveCd: async () => ({
				ok: true,
				url: "http://127.0.0.1:1",
				port: 1,
				reload,
				close,
			}),
		}).run(parsedInput("serve", ["cd"], { simulate: true }) as never);
		await vi.waitFor(() =>
			expect(process.listenerCount("SIGHUP")).toBe(listeners + 1),
		);
		process.emit("SIGHUP");
		process.emit("SIGHUP");
		await vi.waitFor(() => expect(lines).toHaveLength(2));
		expect(lines[0]).toContain("reloaded");
		expect(lines[1]).toContain("reload refused");
		expect(lines.join()).not.toContain("private detail");
		process.emit("SIGTERM");
		expect(await running).toMatchObject({
			ok: true,
			code: "HOBO_SERVE_CD_STOPPED",
		});
		expect(close).toHaveBeenCalledOnce();
		expect(process.listenerCount("SIGHUP")).toBe(listeners);
	});
});

describe("holding the process open", () => {
	it.each(["SIGINT", "SIGTERM"] as const)(
		"stops on %s and reports it stopped",
		async (signal) => {
			const command = createServeControlCommand({
				hoboHome: home(),
				env: {},
				port: 0,
				log: () => {},
			});
			const running = command.run({
				args: ["control"],
				flags: {},
			} as never);
			await new Promise((resolve) => setImmediate(resolve));
			process.emit(signal as never);
			const result = await running;
			expect(result.ok).toBe(true);
			expect(String(result.message)).toContain("stopped");
		},
	);

	it("still reports the url it had been serving", async () => {
		const command = createServeControlCommand({
			hoboHome: home(),
			env: {},
			port: 0,
			log: () => {},
		});
		const running = command.run({
			args: ["control"],
			flags: {},
		} as never);
		await new Promise((resolve) => setImmediate(resolve));
		process.emit("SIGINT" as never);
		const result = await running;
		expect(String(result.data?.url)).toContain("http://");
	});

	it("binds and returns when the command line asks for --once", async () => {
		const command = createServeControlCommand({
			hoboHome: home(),
			env: {},
			log: () => {},
		});
		const parsed = parseArgv(["serve", "--once", "--port", "0"]);
		const result = await command.run({
			args: parsed.args,
			flags: parsed.flags,
		} as never);
		expect(result).toMatchObject({ ok: true });
		expect(String(result.message)).toContain("bound");
	});
});

it("refuses listener settings carried by mounts before binding", async () => {
	const invalid = {
		operations: { resolve: async () => undefined },
		port: 1234,
	};
	const command = createServeControlCommand({
		controlMounts: invalid,
		hoboHome: home(),
		once: true,
	});
	const cli = createHoboCli({ commands: { serve: command } });
	const result = await cli.run(["serve", "control", "--json"]);
	expect(result.exitCode).not.toBe(0);
	expect(result.stdout + result.stderr).toContain("Unknown control API mount");
});
