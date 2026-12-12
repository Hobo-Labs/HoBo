import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runAnonHostChain } from "./anon-container-hosts/chain.mts";
import {
	readHostCooldown,
	writeHostCooldown,
} from "./anon-container-hosts/cooldown.mts";
import { provisionAnonOpenSaasServer } from "./anon-server-host-chain.mts";

type HostProvisioners = NonNullable<
	Parameters<typeof provisionAnonOpenSaasServer>[1]
>;
function testHosts() {
	return {
		openpouch: vi.fn<HostProvisioners["openpouch"]>(),
		clawdship: vi.fn<HostProvisioners["clawdship"]>(),
		cloudflare: vi.fn<HostProvisioners["cloudflare"]>(),
	};
}

const input = {
	waspAbsRoot: "/test/wasp",
	databaseUrl: "postgresql://local.test/example",
	webClientUrl: "https://example.test",
};
let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(path.join(tmpdir(), "hobo-anon-host-test-"));
	vi.stubEnv("HOBO_ANON_HOST_COOLDOWN_DIR", dir);
});
afterEach(async () => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	await rm(dir, { recursive: true, force: true });
});

it("provisions simulated anonymous hosts without an outbound request", async () => {
	const request = vi
		.fn()
		.mockRejectedValue(new Error("unexpected network request"));
	vi.stubGlobal("fetch", request);
	expect(
		await provisionAnonOpenSaasServer({ ...input, mock: true }),
	).toMatchObject({
		mode: "openpouch-anon",
		mocked: true,
	});
	expect(
		await runAnonHostChain({
			workDir: dir,
			chainKind: "node-dynamic",
			mock: true,
		}),
	).toMatchObject({ host: "openpouch-http", mocked: true });
	expect(request).not.toHaveBeenCalled();
});

describe("OpenSaaS host cooldowns", () => {
	it("shares OpenPouch rate limits with the next placement and honors an explicit pin", async () => {
		const hosts = testHosts();
		hosts.openpouch.mockRejectedValueOnce(
			new Error("HTTP 429 Too Many Requests"),
		);
		await expect(
			provisionAnonOpenSaasServer({ ...input, prefer: "openpouch" }, hosts),
		).rejects.toThrow("429");
		expect(await readHostCooldown("openpouch-http")).toMatchObject({
			reason: "HTTP 429 Too Many Requests",
		});
		expect(await readHostCooldown("clawdship")).toBeNull();

		await expect(
			provisionAnonOpenSaasServer({ ...input, prefer: "openpouch" }, hosts),
		).rejects.toThrow(/OpenPouch is in cooldown until/);
		expect(hosts.openpouch).toHaveBeenCalledTimes(1);
		expect(hosts.cloudflare).not.toHaveBeenCalled();
	});

	it("honors a Clawdship pin and continues to the next available host in automatic mode", async () => {
		const hosts = testHosts();
		await writeHostCooldown("openpouch-http", "429");
		await writeHostCooldown("clawdship", "quota exhausted");
		await expect(
			provisionAnonOpenSaasServer({ ...input, prefer: "clawdship" }, hosts),
		).rejects.toThrow(/Clawdship is in cooldown until/);
		expect(hosts.cloudflare).not.toHaveBeenCalled();
		hosts.cloudflare.mockResolvedValueOnce({
			ok: true,
			serverUrl: "https://temporary.example.test",
			authenticated: false,
			ownership: "anonymous",
			mode: "cloudflare-temp-neon",
			mocked: true,
			realizes: "neon-http-shim",
		});
		expect(
			await provisionAnonOpenSaasServer({ ...input, prefer: "auto" }, hosts),
		).toMatchObject({ mode: "cloudflare-temp-neon" });
		expect(hosts.openpouch).not.toHaveBeenCalled();
		expect(hosts.clawdship).not.toHaveBeenCalled();
		expect(hosts.cloudflare).toHaveBeenCalledTimes(1);
	});
});
