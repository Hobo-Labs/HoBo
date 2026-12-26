import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	createDigitalOceanDropletDefinition,
	DIGITALOCEAN_DROPLET_PRODUCT_ID,
} from "@hobo/cloud-digitalocean";
import { type CommandResult, parseArgv } from "@hobo/commands";
import { defaultDbPath } from "@hobo/runtime-local";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrokerAwareUpCommand } from "../src/broker-up-command.js";
import {
	type PrepareServerAccess,
	shellSettings,
} from "../src/browserless-sign-in.js";
import {
	withServerDown,
	withServerStatus,
} from "../src/dedicated-server-command.js";
import { FIRST_PARTY_DEFINITIONS } from "../src/first-party-catalog.js";
import { createOfferCommand } from "../src/offer-command.js";
import type { OwnerStoreEntries } from "../src/owner-store-session.js";
import {
	ACCOUNT_TOKEN,
	createDigitalOceanApi,
} from "./support/digitalocean-api.js";
import {
	createOfferKeys,
	publishOfferEvidence,
	publishTrustRoot,
	writeOfferProject,
} from "./support/offer-projects.js";

const RECIPE = "recipe.fixture.own-server/v1";
const NOW = 1_754_700_000_000;
const keys = createOfferKeys();
let root: string;
let home: string;
let projectDir: string;
let clock: number;
let api: ReturnType<typeof createDigitalOceanApi>;
let token: string | undefined;

beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), "hobo-own-server-"));
	home = path.join(root, "home");
	projectDir = path.join(root, "project");
	clock = NOW;
	token = ACCOUNT_TOKEN;
	api = createDigitalOceanApi();
	await writeOfferProject(projectDir, {
		name: "own-server",
		resources: { site: "web", nightly: "schedule" },
		recipes: "own-server",
	});
	await publishTrustRoot(home, keys, ["digitalocean"]);
	await publishOfferEvidence(home, keys, NOW, {
		providerId: "digitalocean",
		productDefinitionId: DIGITALOCEAN_DROPLET_PRODUCT_ID,
		creatorAuthorityAfterClaim: "absent",
		claimActionCount: 0,
	});
});
afterEach(() => rm(root, { recursive: true, force: true }));

function runtimeWith(definitions: readonly object[]) {
	return {
		registry: {
			definitions: () => definitions,
			providers: () => [],
			catalogHash: "sha256:0",
		},
	} as never;
}
const { semantics } = createDigitalOceanDropletDefinition({
	conformance: "pass",
	evidenceSignatureValid: true,
	secretCustodyAvailable: true,
});
const tested = runtimeWith(
	FIRST_PARTY_DEFINITIONS.filter(
		({ id }) => id === DIGITALOCEAN_DROPLET_PRODUCT_ID,
	).map((definition) => ({ ...definition, semantics })),
);

const timing = {
	now: () => clock,
	wait: async (ms: number) => {
		clock += ms;
	},
};
const ACCESS = {
	ok: true,
	settings: { INFISICAL_SIGN_IN: "hobo", HOBO_OIDC_AUDIENCE: "it's" },
} as const;
const prepareAccess = vi.fn<PrepareServerAccess>(async () => ACCESS);
const ownerEntries = {
	read: async (name: string) =>
		name === "DIGITALOCEAN_TOKEN" ? token : undefined,
} as OwnerStoreEntries;

async function run(argv: readonly string[], runtime = tested) {
	const { args, flags } = parseArgv([...argv]);
	const located = {
		args,
		flags,
		context: { cwd: projectDir, projectDir, identity: null, clients: {} },
		emitProgress: () => {},
	} as never;
	if (argv[0] === "offer")
		return createOfferCommand({ runtime, now: () => clock, env: {} }).run(
			located,
		);
	if (argv[0] === "up")
		return createBrokerAwareUpCommand({
			env: { HOBO_HOME: home },
			offerRuntime: runtime,
			now: () => clock,
			ownerEntries: () => ownerEntries,
			server: { transport: api.transport, timing, prepareAccess },
			startLocalDeployment: vi.fn(async () => {
				throw new Error("the application must not start on this computer");
			}),
		}).run(located);
	const local = {
		implemented: true,
		run: async (): Promise<CommandResult> => localResult,
	} as const;
	if (argv[0] === "status")
		return withServerStatus(local, { env: { HOBO_HOME: home } }).run(located);
	return withServerDown(local, {
		env: { HOBO_HOME: home },
		ownerEntries: () => ownerEntries,
		transport: api.transport,
		timing,
		terminal: {
			interactive,
			write: (text) => shown.push(text),
			question: async (text) => {
				shown.push(text);
				return answer(text);
			},
		},
	}).run(located);
}
const NOT_DEPLOYED: CommandResult = {
	ok: true,
	status: "not_deployed",
	code: "HOBO_OK",
	message: "local",
};
let localResult = NOT_DEPLOYED;
const LIVE = "Execution: Live, not verified.";
const PREVIEW = `Preview only, nothing changed. ${LIVE}`;
const typePhrase = (question: string) =>
	/"(?<phrase>[^"]+)"/.exec(question)?.groups?.phrase ?? "";
let interactive = true;
let answer = typePhrase;
let shown: string[] = [];
beforeEach(() => {
	localResult = NOT_DEPLOYED;
	interactive = true;
	answer = typePhrase;
	shown = [];
});
const where = () => ["--home", home, "--cwd", projectDir];

async function accept(recipe = RECIPE) {
	const review = await run([
		"offer",
		recipe,
		"--at",
		String(clock),
		...where(),
	]);
	expect(review.ok, JSON.stringify(review)).toBe(true);
	const { offerDigest } = review.data as { offerDigest: string };
	const accepted = await run([
		"offer",
		"accept",
		recipe,
		"--at",
		String(clock),
		"--digest",
		offerDigest,
		...where(),
	]);
	expect(accepted.ok, accepted.message).toBe(true);
	return review;
}

describe("one accepted offer for a dedicated server", () => {
	it("shows the price limit, creates one server and removes it", async () => {
		const review = await accept();
		expect(review.message).toContain(
			"Server: one test-4cpu-16gb in test1, with at least 4 CPUs, 16384 MB of memory and 100 GB of disk, running ubuntu-24-04-x64",
		);
		expect(review.message).toContain(
			"Server price: up to USD 5.00 for 24 hours",
		);
		expect(review.message).toContain(
			"until `hobo down --delete` deletes the server",
		);

		const preview = await run(["up", "--what-if", ...where()]);
		expect(preview.message).toContain("would create one digitalocean server");
		expect(preview.message).toContain(PREVIEW);
		expect(api.requests).toEqual([]);

		const up = await run(["up", ...where()]);
		expect(up).toMatchObject({ ok: true, status: "server_ready" });
		expect(up.message).toContain(LIVE);
		expect(api.records.droplets.size).toBe(1);
		const [droplet] = api.records.droplets.keys();
		const [network] = api.records.vpcs.keys();
		for (const hidden of [droplet, network, "team-1", ACCOUNT_TOKEN])
			expect(JSON.stringify(up)).not.toContain(hidden);
		expect((await run(["up", ...where()])).ok).toBe(true);
		expect(api.creates()).toHaveLength(1);

		expect(await run(["down"])).toMatchObject({
			ok: false,
			code: "HOBO_SERVER_DELETE_REQUIRED",
		});
		expect(api.records.droplets.size).toBe(1);
		const removal = await run(["down", "--what-if"]);
		expect(removal.message).toContain("would delete");
		expect(removal.message).toContain(PREVIEW);
		expect(api.records.droplets.size).toBe(1);
		const down = await run(["down", "--delete"]);
		expect(down).toMatchObject({
			ok: true,
			status: "destroyed",
			data: { server: { mayBeBilled: [] } },
		});
		expect(down.message).toContain("still bills the time");
		expect(down.message).toContain("Delete them in Infisical");
		expect(down.message).toContain(LIVE);
		expect(api.records.droplets.size).toBe(0);
		expect((await run(["down", "--delete"])).message).toBe("local");
		expect(await run(["up", ...where()])).toMatchObject({
			code: "HOBO_SERVER_ENDED",
		});
	});

	it("deletes a server only after its owner types the phrase", async () => {
		await accept();
		await run(["up", ...where()]);
		const sent = api.requests.length;
		interactive = false;
		expect(await run(["down", "--delete"])).toMatchObject({
			ok: false,
			code: "HOBO_SERVER_DELETE_UNCONFIRMED",
		});
		expect(shown).toEqual([]);
		interactive = true;
		for (const typed of ["", "yes", "delete server"]) {
			answer = () => typed;
			expect(await run(["down", "--delete"])).toMatchObject({
				ok: false,
				code: "HOBO_SERVER_DELETE_UNCONFIRMED",
			});
		}
		expect(
			api.requests.slice(sent).filter(({ method }) => method !== "GET"),
		).toEqual([]);
		expect(api.records.droplets.size).toBe(1);
		expect(shown.join("\n")).toContain("all data on it");
		answer = typePhrase;
		expect((await run(["down", "--delete"])).status).toBe("destroyed");
	});

	it("shows and opens the web ports only when the recipe asks", async () => {
		expect((await accept()).message).toContain(
			"Server access: no inbound connection is allowed.",
		);
		const web = await accept("recipe.fixture.own-web-server/v1");
		expect(web.message).toContain("anyone can reach TCP ports 80 and 443");
		expect((await run(["up", ...where()])).ok).toBe(true);
		const [firewall] = [...api.records.firewalls.values()];
		expect(firewall?.inbound_rules).toMatchObject([
			{ ports: "80" },
			{ ports: "443" },
		]);
	});

	it("states how many servers it deletes", async () => {
		await accept();
		await run(["up", ...where()]);
		const [droplet] = [...api.records.droplets.values()];
		api.records.droplets.set("9999", { ...droplet, id: 9999 });
		answer = (question) => typePhrase(question).replace("2 servers", "server");
		expect((await run(["down", "--delete"])).code).toBe(
			"HOBO_SERVER_DELETE_UNCONFIRMED",
		);
		expect(shown.join("\n")).toContain("all 2 digitalocean servers");
		expect(api.records.droplets.size).toBe(2);
		answer = typePhrase;
		expect((await run(["down", "--delete"])).status).toBe("destroyed");
		expect(api.records.droplets.size).toBe(0);
	});

	it("still stops a local deployment and keeps the server", async () => {
		await accept();
		await run(["up", ...where()]);
		localResult = { ...NOT_DEPLOYED, status: "destroyed", message: "stopped" };
		const down = await run(["down"]);
		expect(down).toMatchObject({ ok: true, status: "destroyed" });
		expect(down.message).toContain("stopped");
		expect(down.message).toContain("HoBo kept the digitalocean server");
		expect(down.message).not.toContain(LIVE);
		expect(api.records.droplets.size).toBe(1);
	});

	it("says a deleted server is gone when the deletion is repeated", async () => {
		await accept();
		await run(["up", ...where()]);
		await run(["down", "--delete"]);
		localResult = {
			ok: false,
			status: "refused",
			code: "HOBO_LOCAL_DELETE_UNAVAILABLE",
			message: "nothing here",
		};
		expect(await run(["down", "--delete"])).toMatchObject({
			ok: true,
			status: "not_deployed",
		});
	});

	it("names what may still be billed after an unconfirmed create", async () => {
		await accept();
		api.fail("POST", "/v2/droplets", "lost-request");
		expect(await run(["up", ...where()])).toMatchObject({
			ok: false,
			code: "HOBO_SERVER_CREATE_UNCONFIRMED",
			data: { server: { mayBeBilled: ["network", "firewall", "server"] } },
		});
		expect(await run(["down", "--delete"])).toMatchObject({
			ok: false,
			code: "HOBO_SERVER_REMOVAL_UNCONFIRMED",
			data: { server: { mayBeBilled: ["network", "firewall", "server"] } },
		});
		clock += 600_000;
		expect((await run(["down", "--delete"])).message).toContain(
			"keeps USD 4.80 held",
		);
	});

	it("is unavailable without a credential, a broker or passing checks", async () => {
		await accept();
		token = undefined;
		expect(await run(["up", ...where()])).toMatchObject({
			ok: false,
			code: "HOBO_SERVER_UNAVAILABLE",
		});
		expect(
			await run(["up", "--broker", "https://public.example.com", ...where()]),
		).toMatchObject({ code: "HOBO_USAGE" });
		expect(api.requests).toEqual([]);
		expect(
			await run(
				["offer", RECIPE, "--at", String(clock), ...where()],
				runtimeWith(FIRST_PARTY_DEFINITIONS),
			),
		).toMatchObject({
			ok: false,
			status: "unavailable",
			code: "HOBO_OFFER_RECIPE_UNAVAILABLE",
			message: expect.stringContaining("not proven it on a live account"),
			data: { unavailableReasons: [{ code: "CONFORMANCE_FAILED" }] },
		});
	});

	it("rents nothing while the server could not be signed in to", async () => {
		await accept();
		const refused = {
			ok: false,
			message: "No issuer is configured.",
			remediation: "Run `hobo login`.",
		} as const;
		prepareAccess.mockResolvedValueOnce(refused);
		expect(await run(["up", ...where()])).toMatchObject({
			ok: false,
			code: "HOBO_SERVER_UNAVAILABLE",
			message:
				"hobo up: No issuer is configured. HoBo sent no request for a server.",
			remediation: ["Run `hobo login`."],
		});
		expect(api.requests.filter(({ method }) => method !== "GET")).toEqual([]);

		const up = await run(["up", ...where()]);
		expect(up.message).toContain(shellSettings(ACCESS.settings));
		expect(up.message).toContain("export HOBO_OIDC_AUDIENCE='it'\\''s'");

		const status = await run(["status"]);
		expect(status.message).toContain(shellSettings(ACCESS.settings));

		prepareAccess.mockClear();
		const again = await run(["up", ...where()]);
		expect(again).toMatchObject({ ok: true, status: "server_ready" });
		expect(again.data).toMatchObject({ serverSettings: ACCESS.settings });
		expect(prepareAccess).not.toHaveBeenCalled();
		expect(api.creates()).toHaveLength(1);
	});

	it("does not rent a server if the offer expires during sign-in", async () => {
		await accept();
		const read = vi
			.spyOn(ownerEntries, "read")
			.mockImplementationOnce(async () => {
				clock += 24 * 3_600_000;
				return ACCOUNT_TOKEN;
			});
		try {
			expect(await run(["up", ...where()])).toMatchObject({
				ok: false,
				code: "HOBO_UP_OFFER_EXPIRED",
			});
			expect(api.requests.filter(({ method }) => method !== "GET")).toEqual([]);
		} finally {
			read.mockRestore();
		}
	});

	it("rents nothing in place of a required hosting budget", async () => {
		await accept();
		expect(await run(["up", "--budget-id", "team", ...where()])).toMatchObject({
			ok: false,
		});
		expect(api.requests).toEqual([]);
	});

	it("rents no second server after the project folder moved", async () => {
		await accept();
		await run(["up", ...where()]);
		const moved = projectDir;
		projectDir = path.join(root, "moved");
		await rename(moved, projectDir);
		await accept();
		expect(await run(["up", ...where()])).toMatchObject({
			ok: false,
			code: "HOBO_SERVER_STANDING",
		});
		expect(api.creates()).toHaveLength(1);
	});

	it("still answers when another project's server record is unreadable", async () => {
		const broken = path.join(home, "servers", "broken");
		await mkdir(broken, { recursive: true });
		await writeFile(defaultDbPath(broken), "not a database");
		for (const command of ["status", "down"]) {
			const result = await run([command]);
			expect(result.ok).toBe(true);
			expect(result.message).toContain("could not read 1 server record");
		}
	});

	it("keeps naming a server whose offer no longer applies", async () => {
		await accept();
		await run(["up", ...where()]);
		expect(await run(["status"])).toMatchObject({
			status: "server_rented",
			data: { server: { mayBeBilled: ["network", "firewall", "server"] } },
		});
		clock += 25 * 3_600_000;
		for (const argv of [["up"], ["up", "--what-if"]])
			expect(await run([...argv, ...where()])).toMatchObject({
				ok: false,
				code: "HOBO_SERVER_STANDING",
			});
		expect(
			await run(["down", "--recovery", "server=backup:ref"]),
		).toMatchObject({ ok: false, code: "HOBO_USAGE" });
		expect(api.records.droplets.size).toBe(1);

		const moved = projectDir;
		projectDir = path.join(root, "moved");
		await rename(moved, projectDir);
		for (const command of ["down", "status"])
			expect((await run([command])).message).toContain(
				`${moved} may still be billed`,
			);
		await rename(projectDir, moved);
		projectDir = moved;
		expect((await run(["down", "--delete"])).status).toBe("destroyed");
		expect((await run(["status"])).message).toBe("local");
	});
});
