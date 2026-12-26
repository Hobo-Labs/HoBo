import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DIGITALOCEAN_DROPLET_PRODUCT_ID } from "@hobo/cloud-digitalocean";
import type { DedicatedServerTerms } from "@hobo/manifest-recipes";
import { claimOwnership, parseResolveRequest } from "@hobo-labs/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	provisionDedicatedServer,
	removeDedicatedServer,
	type ServerDeletion,
	type ServerTiming,
	serverNameOf,
} from "../src/dedicated-server.js";
import { openDigitalOcean } from "../src/dedicated-server-digitalocean.js";
import { serverFundsState } from "../src/dedicated-server-funds.js";
import {
	appendServerEvent,
	readServerRecord,
	type ServerProject,
} from "../src/dedicated-server-journal.js";
import { setupDigestOf } from "../src/dedicated-server-setup.js";
import { prepareHostingProviderDesired } from "../src/provider-hosting-catalog.js";
import {
	ACCOUNT_TOKEN,
	createDigitalOceanApi,
	TEST_SIZE,
} from "./support/digitalocean-api.js";

const SETUP = "#!/bin/bash\ntrue\n";
const OFFER = `sha256:${"a".repeat(64)}`;
const NAME = serverNameOf(OFFER);
const TERMS = {
	region: "test1",
	size: TEST_SIZE.slug,
	image: "ubuntu-24-04-x64",
	minimumVcpus: 4,
	minimumMemoryMb: 16_384,
	minimumDiskGb: 100,
	hours: 24,
	maximumUsdMicros: 5_000_000,
	setupDigest: setupDigestOf(SETUP),
};
const HELD = 4_800_000;

let home: string;
let project: ServerProject;
const UNANSWERED_MS = 600_000;
let clock: number;
let api: ReturnType<typeof createDigitalOceanApi>;
const timing: Partial<ServerTiming> = {
	now: () => clock,
	wait: async (ms) => {
		clock += ms;
	},
};

beforeEach(async () => {
	home = await mkdtemp(path.join(tmpdir(), "hobo-server-"));
	project = { home, projectDir: home };
	clock = 1_800_000_000_000;
	api = createDigitalOceanApi();
});
afterEach(() => rm(home, { recursive: true, force: true }));

const connect = () =>
	openDigitalOcean({
		home,
		token: ACCOUNT_TOKEN,
		transport: api.transport,
		now: () => clock,
	});
async function up(
	offerDigest = OFFER,
	setup = SETUP,
	terms: DedicatedServerTerms = TERMS,
	prepareAccess?: () => Promise<Record<string, string>>,
) {
	return provisionDedicatedServer({
		...(prepareAccess && { prepareAccess }),
		project,
		provider: await connect(),
		transport: api.transport,
		timing,
		offerDigest,
		terms,
		setup,
	});
}
async function down(
	confirm: (deletion: ServerDeletion) => Promise<void> = async () => {},
) {
	return removeDedicatedServer({
		project,
		provider: await connect(),
		transport: api.transport,
		timing,
		confirm,
	});
}
async function funds() {
	const record = await readServerRecord(project);
	if (!record) throw new Error("no server record");
	return serverFundsState(project, record.hold);
}

function refusedCreate() {
	api.fail("POST", "/v2/droplets", { status: 422 });
	return up();
}

async function interruptedCreate(received: boolean) {
	api.fail("POST", "/v2/droplets", { status: 422 });
	await expect(up()).rejects.toMatchObject({
		code: "HOBO_SERVER_CREATE_REFUSED",
	});
	await appendServerEvent(project, {
		type: "server.PartSent",
		data: { kind: "server", atMs: clock },
	});
	if (!received) return;
	const [refused] = api.creates();
	api.handle({
		method: "POST",
		path: "/v2/droplets",
		token: `Bearer ${ACCOUNT_TOKEN}`,
		body: JSON.stringify(refused?.body),
	});
}

describe("a dedicated server from an accepted offer", () => {
	it("creates one server behind a closed firewall and keeps the cost held", async () => {
		const first = await up();
		expect(first.ready).toBe(true);
		expect(api.creates()).toHaveLength(1);
		const [network] = [...api.records.vpcs.keys()];
		expect(api.creates()[0]?.body).toMatchObject({
			name: NAME,
			region: TERMS.region,
			size: TERMS.size,
			image: TERMS.image,
			vpc_uuid: network,
			user_data: SETUP,
			tags: expect.arrayContaining([NAME]),
		});
		expect(api.creates()[0]?.body).not.toHaveProperty("ssh_keys");
		expect(api.creates("/v2/firewalls")[0]?.body).toMatchObject({
			inbound_rules: [],
			tags: [NAME],
		});
		const paths = api.requests
			.filter(({ method }) => method === "POST")
			.map(({ path: at }) => at);
		expect(paths.indexOf("/v2/firewalls")).toBeLessThan(
			paths.indexOf("/v2/droplets"),
		);
		expect(await funds()).toMatchObject({
			status: "held",
			reservedMicros: HELD,
		});

		await up();
		expect(api.creates()).toHaveLength(1);
		expect(api.records.vpcs.size).toBe(1);
		expect(api.records.firewalls.size).toBe(1);
	});

	it.each(["/v2/vpcs", "/v2/firewalls", "/v2/droplets"])(
		"adopts what a lost %s answer created",
		async (at) => {
			api.fail("POST", at, "lost-response");
			expect((await up()).ready).toBe(true);
			expect(api.creates(at)).toHaveLength(1);
			expect(api.records.droplets.size).toBe(1);
			expect((await funds())?.status).toBe("uncertain");
		},
	);

	it("sends no second request while the first may still appear", async () => {
		api.fail("POST", "/v2/droplets", "lost-request");
		const started = clock;
		for (let run = 0; run < 2; run += 1)
			await expect(up()).rejects.toMatchObject({
				code: "HOBO_SERVER_CREATE_UNCONFIRMED",
			});
		expect(clock - started).toBeGreaterThanOrEqual(120_000);
		expect(api.creates()).toHaveLength(1);
		clock = started + UNANSWERED_MS;
		expect((await up()).ready).toBe(true);
		expect(api.creates()).toHaveLength(2);
		expect(api.records.droplets.size).toBe(1);
	});

	it.each([true, false])(
		"continues after the process ended during the create, request received: %s",
		async (received) => {
			await interruptedCreate(received);
			const sent = api.creates().length;
			if (!received) {
				await expect(up()).rejects.toMatchObject({
					code: "HOBO_SERVER_CREATE_UNCONFIRMED",
				});
				expect(api.creates()).toHaveLength(sent);
				clock += UNANSWERED_MS;
			}
			expect((await up()).ready).toBe(true);
			expect(api.creates()).toHaveLength(received ? sent : sent + 1);
			expect(api.records.droplets.size).toBe(1);
			expect((await funds())?.status).toBe("uncertain");
		},
	);

	it("keeps the held amount when the provider never confirms the create", async () => {
		api.fail("POST", "/v2/droplets", "lost-request");
		await expect(up()).rejects.toMatchObject({
			code: "HOBO_SERVER_CREATE_UNCONFIRMED",
		});
		expect(await funds()).toMatchObject({
			status: "uncertain",
			reservedMicros: HELD,
		});
		clock += UNANSWERED_MS;
		expect((await up()).ready).toBe(true);
		expect(api.records.droplets.size).toBe(1);
	});

	it("keeps the hold on a quota refusal and settles nothing until removal", async () => {
		api.fail("POST", "/v2/droplets", { status: 422 });
		await expect(up()).rejects.toMatchObject({
			code: "HOBO_SERVER_CREATE_REFUSED",
		});
		expect(await funds()).toMatchObject({
			status: "held",
			reservedMicros: HELD,
		});
		expect((await down())?.created).toBe(false);
		expect(await funds()).toMatchObject({ status: "settled", actualMicros: 0 });
		expect(api.records.vpcs.size + api.records.firewalls.size).toBe(0);
		await expect(up()).rejects.toMatchObject({ code: "HOBO_SERVER_ENDED" });
	});

	it.each([
		["HOBO_SERVER_PRICE_CHANGED", { price_hourly: 0.21 }],
		["HOBO_SERVER_CAPACITY_CHANGED", { memory: 8_192 }],
		["HOBO_SERVER_CAPACITY_CHANGED", { regions: ["test2"] }],
		["HOBO_SERVER_CAPACITY_CHANGED", { available: false }],
	])("creates nothing on %s for %o", async (code, change) => {
		api.settings.size = { ...TEST_SIZE, ...change };
		await expect(up()).rejects.toMatchObject({ code });
		expect(api.requests.filter(({ method }) => method !== "GET")).toEqual([]);
		expect(await readServerRecord(project)).toBeUndefined();
	});

	it("refuses changed setup, another offer and an ended term", async () => {
		await expect(up(OFFER, "changed")).rejects.toMatchObject({
			code: "HOBO_SERVER_SETUP_CHANGED",
		});
		await up();
		await expect(up(`sha256:${"b".repeat(64)}`)).rejects.toMatchObject({
			code: "HOBO_SERVER_OTHER_OFFER",
		});
		clock += TERMS.hours * 3_600_000;
		await expect(up()).rejects.toMatchObject({
			code: "HOBO_SERVER_TERM_ENDED",
		});
		expect(api.records.droplets.size).toBe(1);
	});

	it("changes nothing with a token for another account", async () => {
		await up();
		api.settings.team = "team-2";
		for (const command of [up, down])
			await expect(command()).rejects.toMatchObject({
				code: "HOBO_SERVER_OTHER_ACCOUNT",
			});
		expect(api.creates()).toHaveLength(1);
		expect(api.records.droplets.size).toBe(1);
		api.settings.team = "team-1";
		expect((await down())?.created).toBe(true);
	});

	it("creates nothing in a restricted account but still removes from it", async () => {
		api.settings.status = "warning";
		await expect(up()).rejects.toMatchObject({
			code: "HOBO_SERVER_ACCOUNT_REFUSED",
		});
		api.settings.status = "active";
		await up();
		api.settings.status = "warning";
		await down();
		expect(api.records.droplets.size).toBe(0);
	});

	it("can still find and remove a server with the catalog's original owner mark", async () => {
		const { ownershipRef } = prepareHostingProviderDesired("digitalocean", {
			source: false,
			productId: DIGITALOCEAN_DROPLET_PRODUCT_ID,
			logicalId: NAME,
			ownershipRef: OFFER,
			operationId: OFFER,
			artifactId: TERMS.setupDigest,
			parameters: {},
		});
		await up();
		expect(api.creates()[0]?.body?.tags).toContain(
			`hobo-owner:${ownershipRef}`,
		);
		expect((await up()).ready).toBe(true);
		expect(api.creates()).toHaveLength(1);
		await down();
		expect(api.records.droplets.size).toBe(0);
	});

	it("leaves a server alone that carries its name but not its owner mark", async () => {
		api.records.droplets.set("7", {
			id: 7,
			name: NAME,
			status: "active",
			region: { slug: "test1" },
			tags: [],
		});
		await expect(up()).rejects.toMatchObject({ code: "HOBO_SERVER_NOT_OURS" });
		expect(api.creates()).toEqual([]);
		await down();
		expect(api.records.droplets.size).toBe(1);
	});
});

describe("an answer that stays uncertain", () => {
	it.each([422, 503])(
		"stays unconfirmed when a later attempt gets HTTP %s",
		async (status) => {
			api.fail("POST", "/v2/droplets", "lost-request");
			api.fail("POST", "/v2/droplets", { status });
			for (let run = 0; run < 2; run += 1) {
				await expect(up()).rejects.toMatchObject({
					code: "HOBO_SERVER_CREATE_UNCONFIRMED",
				});
				clock += UNANSWERED_MS;
			}
			const record = await readServerRecord(project);
			expect(record?.steps.get("server")?.state).toBe("unconfirmed");
			expect((await funds())?.status).toBe("uncertain");
		},
	);

	it("names the server so that a lost answer can still be proven", () => {
		const request = parseResolveRequest({
			ref: {
				slot: "service",
				productId: "fixture.firewall/v1",
				logicalId: NAME,
			},
			desired: {},
			credentialRef: "owner://fixture",
			owner: OFFER,
		});
		const claim = (name: string) =>
			claimOwnership(request, {
				label: "Firewall",
				name,
				physicalId: "firewall-1",
				evidence: { kind: "recorded-id" },
			}).physicalId;
		expect(claim(NAME)).toBe("firewall-1");
		expect(() => claim(`${NAME}0`)).toThrow("no record of creating it");
	});

	it("opens only the web ports when the offer says so", async () => {
		const web = { ...TERMS, publicWeb: true } as const;
		await up(OFFER, SETUP, web);
		expect(api.creates("/v2/firewalls")[0]?.body?.inbound_rules).toEqual(
			["80", "443"].map((ports) => ({
				protocol: "tcp",
				ports,
				action: "allow",
				sources: { addresses: ["0.0.0.0/0", "::/0"] },
			})),
		);
		expect((await up(OFFER, SETUP, web)).ready).toBe(true);
		const [id, firewall] = [...api.records.firewalls][0] ?? [];
		if (!id) throw new Error("no firewall");
		api.records.firewalls.set(id, {
			...firewall,
			inbound_rules: [
				{
					protocol: "tcp",
					ports: "22",
					action: "allow",
					sources: { addresses: ["0.0.0.0/0"] },
				},
			],
		});
		await expect(up(OFFER, SETUP, web)).rejects.toMatchObject({
			code: "HOBO_SERVER_TERMS_NOT_MET",
		});
	});

	it("creates no server behind a firewall that someone opened", async () => {
		api.fail("POST", "/v2/droplets", { status: 422 });
		await expect(up()).rejects.toBeDefined();
		const [id, firewall] = [...api.records.firewalls][0] ?? [];
		if (!id) throw new Error("no firewall");
		api.records.firewalls.set(id, {
			...firewall,
			inbound_rules: [
				{ protocol: "tcp", ports: "22", sources: { addresses: ["0.0.0.0/0"] } },
			],
		});
		await expect(up()).rejects.toMatchObject({
			code: "HOBO_SERVER_TERMS_NOT_MET",
		});
		expect(api.records.droplets.size).toBe(0);
	});

	it("keeps waiting for a server through failed reads", async () => {
		const provider = await connect();
		let reads = 0;
		const result = await provisionDedicatedServer({
			project,
			provider,
			transport: async (request) => {
				if (request.method === "GET" && api.records.droplets.size > 0) {
					reads += 1;
					if (reads < 3) return { status: 502, headers: {}, body: "" };
				}
				return api.transport(request);
			},
			timing,
			offerDigest: OFFER,
			terms: TERMS,
			setup: SETUP,
		});
		expect(result.ready).toBe(true);
	});

	it("does not report success for a server the provider dropped", async () => {
		const provider = await connect();
		await expect(
			provisionDedicatedServer({
				project,
				provider,
				transport: async (request) => {
					const response = await api.transport(request);
					if (request.method === "POST" && request.url.endsWith("/droplets"))
						api.records.droplets.clear();
					return response;
				},
				timing,
				offerDigest: OFFER,
				terms: TERMS,
				setup: SETUP,
			}),
		).rejects.toMatchObject({ code: "HOBO_SERVER_MISSING" });
	});
});

describe("terms that change around a server", () => {
	it("keeps the original wait when the term expires before an unanswered create can be retried", async () => {
		await interruptedCreate(false);
		const sentAt = clock;
		clock += TERMS.hours * 3_600_000 - 1;
		const { transport } = api;
		let repriced = false;
		api.transport = async (request) => {
			const response = await transport(request);
			const { pathname } = new URL(request.url);
			if (pathname === "/v2/sizes") repriced = true;
			if (repriced && request.method === "GET" && pathname === "/v2/droplets")
				clock += 1;
			return response;
		};
		await expect(up()).rejects.toMatchObject({
			code: "HOBO_SERVER_TERM_ENDED",
		});
		expect(api.creates()).toHaveLength(1);
		expect(
			(await readServerRecord(project))?.steps.get("server"),
		).toMatchObject({
			state: "unconfirmed",
			atMs: sentAt,
		});
		expect(await down()).toMatchObject({ created: false, released: false });
		expect(await funds()).toMatchObject({
			status: "uncertain",
			reservedMicros: HELD,
		});
	});

	it("sends no create if the term ends during the provider lookup", async () => {
		await expect(refusedCreate()).rejects.toMatchObject({
			code: "HOBO_SERVER_CREATE_REFUSED",
		});
		clock += TERMS.hours * 3_600_000 - 1;
		await expect(
			provisionDedicatedServer({
				project,
				provider: await connect(),
				transport: async (request) => {
					const response = await api.transport(request);
					if (
						request.method === "GET" &&
						new URL(request.url).pathname === "/v2/droplets"
					)
						clock += 1;
					return response;
				},
				timing,
				offerDigest: OFFER,
				terms: TERMS,
				setup: SETUP,
			}),
		).rejects.toMatchObject({ code: "HOBO_SERVER_TERM_ENDED" });
		expect(api.creates()).toHaveLength(1);
		expect(api.records.droplets.size).toBe(0);
		expect((await down())?.released).toBe(true);
	});

	it("asks for no server above the amount it already holds", async () => {
		api.fail("POST", "/v2/droplets", { status: 422 });
		await expect(up()).rejects.toBeDefined();
		const sent = api.creates().length;
		api.settings.size = { ...TEST_SIZE, price_hourly: 0.205 };
		await expect(up()).rejects.toMatchObject({
			code: "HOBO_SERVER_PRICE_CHANGED",
		});
		expect(api.creates()).toHaveLength(sent);
	});

	it.each([
		["the firewall tag", { tags: ["other"] }],
		["the network", { vpc_uuid: "vpc-other" }],
		["the image", { image: { id: 2, slug: "other" } }],
	])("refuses a server that lost %s", async (_name, change) => {
		await up();
		const [id, droplet] = [...api.records.droplets][0] ?? [];
		if (!id || !Array.isArray(droplet?.tags)) throw new Error("no server");
		const owner = droplet.tags.filter((tag) => tag !== NAME);
		api.records.droplets.set(id, {
			...droplet,
			...change,
			...("tags" in change ? { tags: owner } : undefined),
		});
		await expect(up()).rejects.toMatchObject({
			code: "HOBO_SERVER_TERMS_NOT_MET",
		});
	});
});

describe("removing a dedicated server", () => {
	it("stays open until an unanswered create can no longer appear", async () => {
		await interruptedCreate(false);
		await expect(down()).rejects.toMatchObject({
			code: "HOBO_SERVER_REMOVAL_UNCONFIRMED",
		});
		expect(await readServerRecord(project)).toMatchObject({ closed: false });
		expect(api.records.firewalls.size).toBe(1);
		const [refused] = api.creates();
		api.handle({
			method: "POST",
			path: "/v2/droplets",
			token: `Bearer ${ACCOUNT_TOKEN}`,
			body: JSON.stringify(refused?.body),
		});
		expect((await down())?.created).toBe(true);
		expect(api.records.droplets.size).toBe(0);
	});

	it("closes an unanswered create without releasing its hold", async () => {
		await interruptedCreate(false);
		clock += UNANSWERED_MS;
		expect(await down()).toMatchObject({ created: false, released: false });
		expect(await funds()).toMatchObject({
			status: "uncertain",
			reservedMicros: HELD,
		});
	});

	it("deletes both servers when neither create was ever answered", async () => {
		await interruptedCreate(true);
		const [droplet] = [...api.records.droplets.values()];
		api.records.droplets.set("9999", { ...droplet, id: 9999 });
		await down();
		expect(api.records.droplets.size).toBe(0);
		expect((await funds())?.status).toBe("uncertain");
	});

	it("deletes the server, firewall and network and keeps the charge open", async () => {
		await up();
		expect((await down())?.created).toBe(true);
		expect(api.records.droplets.size).toBe(0);
		expect(api.records.firewalls.size).toBe(0);
		expect(api.records.vpcs.size).toBe(0);
		expect((await funds())?.status).toBe("held");
		expect(await down()).toBeUndefined();
	});

	it("also deletes a second server with the same name and owner mark", async () => {
		await up();
		const [droplet] = [...api.records.droplets.values()];
		api.records.droplets.set("9999", { ...droplet, id: 9999 });
		await expect(up()).rejects.toMatchObject({
			code: "HOBO_SERVER_DUPLICATE",
		});
		await down();
		expect(api.records.droplets.size).toBe(0);
	});

	it("asks about every server it found before it deletes one", async () => {
		await expect(refusedCreate()).rejects.toMatchObject({
			code: "HOBO_SERVER_CREATE_REFUSED",
		});
		const [refused] = api.creates();
		for (let copy = 0; copy < 2; copy += 1)
			api.handle({
				method: "POST",
				path: "/v2/droplets",
				token: `Bearer ${ACCOUNT_TOKEN}`,
				body: JSON.stringify(refused?.body),
			});
		const asked: number[] = [];
		await expect(
			down(async ({ servers }) => {
				asked.push(servers);
				await expect(up()).rejects.toMatchObject({ code: "HOBO_SERVER_BUSY" });
				throw new Error("the owner said no");
			}),
		).rejects.toThrow("the owner said no");
		expect(asked).toEqual([2]);
		expect(api.records.droplets.size).toBe(2);
		expect((await readServerRecord(project))?.removing).toBe(false);
		await down();
		expect(api.records.droplets.size).toBe(0);
	});

	it.each([false, true])(
		"does not delete a server discovered after confirmation (replacement: %s)",
		async (replaced) => {
			await up();
			const [droplet] = api.records.droplets.values();
			await expect(
				down(async ({ servers }) => {
					expect(servers).toBe(1);
					if (replaced) api.records.droplets.clear();
					api.records.droplets.set("9999", { ...droplet, id: 9999 });
				}),
			).rejects.toMatchObject({ code: "HOBO_SERVER_DELETE_UNCONFIRMED" });
			expect(api.requests.filter(({ method }) => method === "DELETE")).toEqual(
				[],
			);
			expect(api.records.droplets.has("9999")).toBe(true);
			expect(api.records.firewalls.size).toBe(1);
			await down();
			expect(api.records.droplets.size).toBe(0);
		},
	);

	it("does not ask when the provider refused the only create", async () => {
		await expect(refusedCreate()).rejects.toMatchObject({
			code: "HOBO_SERVER_CREATE_REFUSED",
		});
		const removed = await down(async () => {
			throw new Error("there is nothing to ask about");
		});
		expect(removed).toMatchObject({ created: false, released: true });
	});

	it("finds a server whose create was never answered", async () => {
		await interruptedCreate(true);
		expect((await down())?.created).toBe(true);
		expect(api.records.droplets.size).toBe(0);
		expect((await funds())?.status).toBe("uncertain");
	});

	it("keeps a region's default network, which the provider never deletes", async () => {
		api.settings.defaultNetwork = true;
		await up();
		await down();
		expect(api.records.droplets.size).toBe(0);
		expect(api.records.vpcs.size).toBe(1);
		const record = await readServerRecord(project);
		expect(record).toMatchObject({ closed: true });
		expect(record?.steps.get("network")?.state).toBe("kept");
	});

	it("stays open while the provider refuses the deletion", async () => {
		await up();
		for (let attempt = 0; attempt < 100; attempt += 1)
			api.fail("DELETE", "/v2/droplets", { status: 500 });
		await expect(down()).rejects.toMatchObject({
			code: "HOBO_SERVER_REMOVAL_UNCONFIRMED",
		});
		expect(await readServerRecord(project)).toMatchObject({
			removing: true,
			closed: false,
		});
		await expect(up()).rejects.toMatchObject({ code: "HOBO_SERVER_ENDED" });
	});
});

function renameServer() {
	const [entry] = api.records.droplets;
	if (!entry) throw new Error("no server to rename");
	const [id, droplet] = entry;
	api.records.droplets.set(id, { ...droplet, name: "renamed" });
}

describe("a renamed server that still carries the offer tag", () => {
	it("does not retry an unanswered create after the wait", async () => {
		await interruptedCreate(true);
		renameServer();
		clock += UNANSWERED_MS;
		const requests = api.creates().length;
		await expect(up()).rejects.toMatchObject({
			code: "HOBO_SERVER_CREATE_UNCONFIRMED",
		});
		expect(api.creates()).toHaveLength(requests);
		expect(api.records.droplets.size).toBe(1);
		expect((await funds())?.status).toBe("uncertain");
	});

	it.each([false, true])(
		"preserves all resources if an unrecorded server changes name (during confirmation: %s)",
		async (during) => {
			await interruptedCreate(true);
			clock += UNANSWERED_MS;
			if (!during) renameServer();
			let asked = false;
			await expect(
				down(async ({ servers }) => {
					asked = true;
					expect(servers).toBe(1);
					if (during) renameServer();
				}),
			).rejects.toMatchObject({ code: "HOBO_SERVER_DELETE_UNCONFIRMED" });
			expect(asked).toBe(during);
			expect(api.requests.filter(({ method }) => method === "DELETE")).toEqual(
				[],
			);
			expect(api.records.droplets.size).toBe(1);
			expect(api.records.firewalls.size).toBe(1);
			expect(api.records.vpcs.size).toBe(1);
		},
	);

	it("can still remove the recorded server by its verified ID", async () => {
		await up();
		renameServer();
		const counts: number[] = [];
		await down(async ({ servers }) => {
			counts.push(servers);
		});
		expect(counts).toEqual([1]);
		expect(api.records.droplets.size).toBe(0);
	});
});

it("does not send a retry if a renamed server appears during repricing", async () => {
	await interruptedCreate(true);
	renameServer();
	const sentAt = clock;
	clock += UNANSWERED_MS;
	const requests = api.creates().length;
	const [entry] = api.records.droplets;
	if (!entry) throw new Error("no server");
	api.records.droplets.clear();
	const transport = api.transport;
	api.transport = async (request) => {
		const response = await transport(request);
		if (new URL(request.url).pathname === "/v2/sizes")
			api.records.droplets.set(...entry);
		return response;
	};
	await expect(up()).rejects.toMatchObject({
		code: "HOBO_SERVER_CREATE_UNCONFIRMED",
	});
	expect(api.creates()).toHaveLength(requests);
	expect(api.records.droplets.size).toBe(1);
	expect((await readServerRecord(project))?.steps.get("server")).toMatchObject({
		state: "unconfirmed",
		atMs: sentAt,
	});
});

describe("the server's sign-in", () => {
	const SETTINGS = { INFISICAL_SIGN_IN: "hobo" };
	const failing = async () => {
		throw new Error("signed out");
	};
	const sent = () => api.requests.filter(({ method }) => method !== "GET");

	it("is not prepared for a server that would cost more than the offer", async () => {
		const prepareAccess = vi.fn(async () => SETTINGS);
		await expect(
			up(OFFER, SETUP, { ...TERMS, maximumUsdMicros: 1 }, prepareAccess),
		).rejects.toMatchObject({ code: "HOBO_SERVER_PRICE_CHANGED" });
		expect(prepareAccess).not.toHaveBeenCalled();
	});

	it("is ready before the first request and before a retried one", async () => {
		await expect(up(OFFER, SETUP, TERMS, failing)).rejects.toThrow(
			"signed out",
		);
		expect(sent()).toEqual([]);
		expect(await readServerRecord(project)).toBeUndefined();

		await expect(refusedCreate()).rejects.toMatchObject({
			code: "HOBO_SERVER_CREATE_REFUSED",
		});
		const before = api.creates().length;
		await expect(up(OFFER, SETUP, TERMS, failing)).rejects.toThrow(
			"signed out",
		);
		expect(api.creates()).toHaveLength(before);
	});

	it("does not stop the check of a server that already exists", async () => {
		await up();
		const { record, ready } = await up(OFFER, SETUP, TERMS, failing);
		expect([ready, record.settings]).toEqual([true, undefined]);
		const later = await up(OFFER, SETUP, TERMS, async () => SETTINGS);
		expect(later.record.settings).toEqual(SETTINGS);
		const kept = await up(OFFER, SETUP, TERMS, failing);
		expect(kept.record.settings).toEqual(SETTINGS);
	});
});
