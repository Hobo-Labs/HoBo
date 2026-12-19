import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type OverlayJoinOptions, parseTenantId } from "@hobo/core";
import { loadPactDirectory } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requirePact } from "../contracts/helpers/pact-fetch.js";
import { createNetbirdOverlay } from "../src/overlay/netbird.js";
import {
	createTailscaleOverlay,
	type TailscaleRunner,
} from "../src/overlay/tailscale.js";

const STATUS_JSON = JSON.stringify({
	Self: {
		ID: "node-abc",
		DNSName: "laptop.tailnet.ts.net.",
		TailscaleIPs: ["100.64.0.1"],
	},
});
const KEY_FLAG = "--auth-key=file:";

function joinOptions(authKey?: string): OverlayJoinOptions {
	const base = {
		tenantId: parseTenantId("acme"),
		hostname: "laptop-1",
		tags: ["tag:hobo-fleet"],
	};
	return authKey === undefined ? base : { ...base, authKey };
}

type Seen = { args: string[]; mode?: number; content?: string };

function recordingRunner(seen: Seen[]): TailscaleRunner {
	return (args) => {
		const entry: Seen = { args: [...args] };
		const keyArg = args.find((arg) => arg.startsWith(KEY_FLAG));
		if (keyArg !== undefined) {
			const path = keyArg.slice(KEY_FLAG.length);
			entry.mode = statSync(path).mode & 0o777;
			entry.content = readFileSync(path, "utf8");
		}
		seen.push(entry);
		return {
			ok: true,
			stdout: args[0] === "status" ? STATUS_JSON : "",
			stderr: "",
		};
	};
}

describe("tailscale join credential", () => {
	it("is read by tailscale from a private file, never from argv, and the file is gone afterwards", async () => {
		const seen: Seen[] = [];
		const net = createTailscaleOverlay({ run: recordingRunner(seen) });
		await net.join(joinOptions("tskey-auth-secret-value"));

		const up = seen.find((entry) => entry.args[0] === "up");
		expect(up).toBeDefined();
		expect(seen.flatMap((entry) => entry.args).join(" ")).not.toContain(
			"tskey-auth-secret-value",
		);
		expect(up?.mode).toBe(0o600);
		expect(up?.content).toBe("tskey-auth-secret-value");
		const path =
			up?.args
				.find((arg) => arg.startsWith(KEY_FLAG))
				?.slice(KEY_FLAG.length) ?? "";
		expect(existsSync(path)).toBe(false);
	});

	it("removes the file even when tailscale fails", async () => {
		const paths: string[] = [];
		const net = createTailscaleOverlay({
			run: (args) => {
				const keyArg = args.find((arg) => arg.startsWith(KEY_FLAG));
				if (keyArg !== undefined) paths.push(keyArg.slice(KEY_FLAG.length));
				return {
					ok: args[0] === "status",
					stdout: args[0] === "status" ? STATUS_JSON : "",
					stderr: "authkey expired",
				};
			},
		});
		const result = await net.join(joinOptions("tskey-auth-secret-value"));
		expect(result.notes.join(" ")).toContain("authkey expired");
		expect(paths).toHaveLength(1);
		expect(existsSync(paths[0] ?? "")).toBe(false);
	});

	it("names the enrollment OverlayJoin, not an environment variable, when none is given", async () => {
		const net = createTailscaleOverlay({ run: recordingRunner([]) });
		const result = await net.join(joinOptions());
		const notes = result.notes.join(" ");
		expect(notes).toMatch(/existing tailscale session/u);
		expect(notes).toMatch(/OverlayJoin/u);
		expect(notes).not.toMatch(/AUTHKEY|env/u);
	});
});

describe("netbird join credential", () => {
	let world: PactWorld;

	beforeEach(async () => {
		const pacts = await loadPactDirectory(
			join(dirname(fileURLToPath(import.meta.url)), "../contracts/pacts"),
		);
		world = pactBackedTransport(requirePact(pacts, "NetbirdManagementApi"));
	});

	afterEach(() => {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
	});

	it("enrolls only with the credential given to join", async () => {
		const net = createNetbirdOverlay({
			managementUrl: "https://netbird.test",
			fetchImpl: world.fetchImpl,
		});
		const result = await net.join({
			...joinOptions("setup-key"),
			hostname: "j1",
		});
		expect(world.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			"POST /api/setup-keys/validate",
		]);
		expect(world.calls[0]?.body).toEqual({ key: "setup-key", name: "j1" });
		expect(result.ready).toBe(true);
	});
});
