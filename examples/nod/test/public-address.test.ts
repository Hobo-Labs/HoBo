import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:https";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applicationStatus } from "@hobo/management/operations";
import { afterAll, assert, expect, it, type TestContext, vi } from "vitest";

import { localNodObserver } from "../src/application.mts";
import nod from "../src/bindle.js";
import { revision } from "../src/images.js";
import {
	changeAddress,
	dnsRecords,
	hostOf,
	originOf,
	type PublicAddress,
	readAddress,
	saveAddress,
	servedAddress,
} from "../src/public-address.mts";
import { checkAddress, type Lookups } from "../src/public-check.mts";
import { proxyConfiguration, startProxy } from "../src/public-proxy.mts";
import { localNodStatus } from "../src/status.mts";
import { testAuthority } from "./support/certificates.ts";

const missing = Object.assign(new Error("missing"), { code: "ENOTFOUND" });
const refused = Object.assign(new Error("refused"), { code: "ESERVFAIL" });
const free = { resolveTxt: () => Promise.reject(missing) };
const authority = testAuthority();
afterAll(() => authority[Symbol.dispose]());

async function newHome({
	onTestFinished,
}: Pick<TestContext, "onTestFinished">) {
	const home = await mkdtemp(join(tmpdir(), "nod-address-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	await mkdir(join(home, "local-containers"), { mode: 0o700 });
	return home;
}

async function allocated(home: string, baseDomain = "example.test") {
	const address = await changeAddress(home, { baseDomain }, free);
	assert(address);
	await saveAddress(home, address);
	return address;
}

async function approve(home: string, publicOrigin?: string) {
	const id = createHash("sha256")
		.update(await realpath(home))
		.digest("hex");
	await writeFile(
		join(home, "local-containers", `${id}.json`),
		JSON.stringify({ publicOrigin }),
	);
	return servedAddress(home, home);
}

async function approved(home: string) {
	const kept = await allocated(home);
	const address = await approve(home, originOf(kept));
	assert(address);
	return address;
}

it("stays on loopback until the owner names a base domain", async (ctx) => {
	const home = await newHome(ctx);
	expect(originOf(await changeAddress(home, {}))).toBeUndefined();
	await expect(readAddress(home)).resolves.toBeUndefined();
});

it("gives each owner another host and keeps it across retries, folders and a return to loopback", async (ctx) => {
	const home = await newHome(ctx);
	const interrupted = await changeAddress(
		home,
		{ baseDomain: "Example.test." },
		free,
	);
	assert(interrupted);
	expect(originOf(await readAddress(home))).toBeUndefined();
	const address = await allocated(home);
	expect(hostOf(address)).toBe(hostOf(interrupted));
	expect(hostOf(address)).toMatch(/^nod-[0-9a-f]{20}\.example\.test$/u);
	const unread = vi.fn();
	expect(await changeAddress(home, {}, { resolveTxt: unread })).toEqual(
		address,
	);
	expect(unread).not.toHaveBeenCalled();
	const loopback = await changeAddress(home, { baseDomain: "" });
	assert(loopback);
	await saveAddress(home, loopback);
	expect(originOf(loopback)).toBeUndefined();
	expect(hostOf(await allocated(home))).toBe(hostOf(address));
	expect(hostOf(await allocated(await newHome(ctx)))).not.toBe(hostOf(address));
	const saved = await stat(join(home, "local-containers", "nod-address.json"));
	expect(saved.mode & 0o777).toBe(0o600);
});

it.each([
	[
		"another owner's record",
		() => Promise.resolve([["other"]]),
		"another owner",
	],
	["DNS that does not answer", () => Promise.reject(refused), "did not answer"],
])("refuses to take an address with %s", async (_name, resolveTxt, reason) => {
	const home = await newHome({ onTestFinished: (run) => afterAll(run) });
	await expect(
		changeAddress(home, { baseDomain: "example.test" }, { resolveTxt }),
	).rejects.toThrow(reason);
	await expect(readAddress(home)).resolves.toBeUndefined();
});

it.each([
	"https://example.test",
	"example.test/nod",
	"example.test:8443",
	"192.0.2.1",
	"localhost",
	"*.example.test",
])("refuses %s as a base domain", async (baseDomain) => {
	const home = await newHome({ onTestFinished: (run) => afterAll(run) });
	await expect(changeAddress(home, { baseDomain }, free)).rejects.toThrow();
});

type Answer = { status: number; owner?: string; type?: string };

async function served(
	ctx: TestContext,
	{
		name,
		until,
		answer = {},
	}: { name?: string; until?: string; answer?: Partial<Answer> } = {},
) {
	const home = await newHome(ctx);
	const record = {
		...(await allocated(home)),
		certificateAuthority: {
			directory: "https://ca.example.test/directory",
			root: authority.root,
		},
	} satisfies PublicAddress;
	await saveAddress(home, record);
	const address = await approve(home, originOf(record));
	assert(address);
	const { host } = address;
	const seen: (string | undefined)[][] = [];
	const server = createServer(
		authority.issue(name ?? host, until),
		({ headers, url }, response) => {
			seen.push([url, headers.host, headers.origin]);
			response
				.writeHead(answer.status ?? 401, {
					"content-type": answer.type ?? "application/json",
					"x-hobo-owner": answer.owner ?? address.proof,
				})
				.end("{}");
		},
	);
	await once(server.listen(0, "127.0.0.1"), "listening");
	ctx.onTestFinished(async () => {
		server.closeAllConnections();
		await server[Symbol.asyncDispose]();
	});
	const at = server.address();
	assert(at instanceof Object);
	const { port } = at;
	const resolver: Lookups = {
		resolveTxt: () => Promise.resolve([[address.proof]]),
		resolve4: () => Promise.resolve(["127.0.0.1"]),
		resolve6: () => Promise.reject<string[]>(missing),
	};
	const check = (changes: Partial<Lookups> = {}) =>
		checkAddress(address, { port, resolver: { ...resolver, ...changes } });
	return { address, check, home, host, port, resolver, seen };
}

it("is ready only through a trusted certificate, the exact origin and this installation", async (ctx) => {
	const { check, host, seen } = await served(ctx);
	expect(await check()).toEqual({ ready: true });
	expect(seen).toEqual([["/api/session", host, `https://${host}`]]);
});

it.for([
	["expired", { until: "20200102000000Z" }, "certificate", "has expired"],
	[
		"issued for another name",
		{ name: "other.test" },
		"certificate",
		"another name",
	],
	[
		"answered by another owner",
		{ answer: { owner: "0" } },
		"owner",
		"something other",
	],
	[
		"set to another origin",
		{ answer: { status: 403 } },
		"origin",
		"does not answer",
	],
	[
		"open without sign-in",
		{ answer: { status: 200 } },
		"origin",
		"sign-in check",
	],
	[
		"answering with a page",
		{ answer: { type: "text/html" } },
		"origin",
		"sign-in check",
	],
] as const)(
	"withholds ready from an address that is %s",
	async ([_name, setup, cause, reason], ctx) => {
		const { check } = await served(ctx, setup);
		expect(await check()).toEqual({
			ready: false,
			cause,
			reason: expect.stringContaining(reason),
		});
	},
);

it("withholds ready from a certificate that no public authority signed", async (ctx) => {
	const { address, port, resolver } = await served(ctx);
	const { certificateAuthority: _private, ...plain } = address;
	expect(await checkAddress(plain, { port, resolver })).toMatchObject({
		ready: false,
		cause: "certificate",
		reason: expect.stringContaining("trusted authority"),
	});
});

it("says that the certificate is missing while the proxy refuses the handshake", async (ctx) => {
	const { address, resolver } = await served(ctx);
	const alert = createTcpServer((socket) => {
		socket.on("error", () => undefined);
		socket.once("data", () => socket.end(Buffer.from([21, 3, 3, 0, 2, 2, 80])));
	});
	await once(alert.listen(0, "127.0.0.1"), "listening");
	ctx.onTestFinished(() => alert[Symbol.asyncDispose]());
	const at = alert.address();
	assert(at instanceof Object);
	expect(
		await checkAddress(address, { port: at.port, resolver }),
	).toMatchObject({
		cause: "certificate",
		reason: expect.stringContaining("no usable certificate yet"),
	});
});

it("reports DNS that never answers before its caller gives up", async (ctx) => {
	const { address, resolver } = await served(ctx);
	const silent = {
		...resolver,
		resolveTxt: () => new Promise<string[][]>(() => undefined),
	};
	expect(
		await checkAddress(address, { resolver: silent, waitMs: 50 }),
	).toMatchObject({ cause: "dns" });
	expect(
		await checkAddress(address, {
			resolver: silent,
			signal: AbortSignal.abort(),
		}),
	).toMatchObject({ cause: "dns" });
});

it("follows the origin that this folder approved, not a later change in the same home", async (ctx) => {
	const home = await newHome(ctx);
	const address = await approved(home);
	const loopback = await changeAddress(home, { baseDomain: "" });
	assert(loopback);
	await saveAddress(home, loopback);
	expect(await servedAddress(home, home)).toEqual(address);
	expect(await approve(home)).toBeUndefined();
});

it("names the DNS record that is missing, foreign or wrong", async (ctx) => {
	const { check } = await served(ctx);
	const absent = () => Promise.reject(missing);
	const outcomes = await Promise.all([
		check({ resolve4: absent }),
		check({ resolveTxt: absent }),
		check({ resolveTxt: () => Promise.resolve([["other"]]) }),
		check({ resolve4: () => Promise.reject(refused) }),
		check({ resolve4: () => Promise.resolve(["127.0.0.1", "127.0.0.2"]) }),
	]);
	expect(outcomes.map((each) => !each.ready && each.cause)).toEqual([
		"dns",
		"dns",
		"owner",
		"dns",
		"connection",
	]);
});

const containers = async () =>
	Object.keys(nod.resources).map((Service) => ({
		Service,
		State: "running",
		Health: "healthy",
		Labels: `org.opencontainers.image.revision=${revision}`,
	}));

it("offers the owner the public address only while its check passes", async (ctx) => {
	const { address, home, host, port, resolver } = await served(ctx);
	const { createServer: plain } = await import("node:http");
	const hosts: (string | undefined)[] = [];
	const local = plain(({ headers }, response) => {
		hosts.push(headers.host);
		response.writeHead(401, { "content-type": "application/json" }).end("{}");
	});
	await once(local.listen(0, "127.0.0.1"), "listening");
	ctx.onTestFinished(() => local[Symbol.asyncDispose]());
	const at = local.address();
	assert(at instanceof Object);
	const seen = async (lookups: Lookups) => {
		const observer = localNodObserver({
			scope: {
				tenant: "owner",
				project: "nod",
				environment: "local",
				resource: "server",
			},
			containers,
			hoboHome: home,
			projectDir: home,
			port: at.port,
			checkPublic: (found) => checkAddress(found, { port, resolver: lookups }),
		});
		return applicationStatus(
			await observer.observe(AbortSignal.timeout(5000)),
			Date.now(),
		);
	};
	expect(await seen(resolver)).toMatchObject({
		state: "ready-for-sign-in",
		tls: "valid",
		open: `https://${host}`,
	});
	const wrong = {
		...resolver,
		resolve4: () => Promise.reject<string[]>(missing),
	};
	expect(await seen(wrong)).toMatchObject({
		state: "degraded",
		next: expect.stringContaining("Point an A or AAAA record"),
		open: null,
	});
	expect(
		await localNodStatus(at.port, address, (found) =>
			checkAddress(found, { port, resolver: wrong }),
		),
	).toMatchObject({ status: "degraded", reason: "public-address-not-ready" });
	expect(new Set(hosts)).toEqual(new Set([host]));
	await rm(join(home, "local-containers", "nod-address.json"));
	expect(await seen(resolver)).toMatchObject({
		state: "degraded",
		next: expect.stringContaining("record of Nod’s public address is missing"),
		open: null,
	});
});

it("tells the owner which DNS records prove and route the address", async (ctx) => {
	const address = await allocated(await newHome(ctx));
	const [proof, route] = dnsRecords(address);
	expect(proof).toBe(`_hobo.${hostOf(address)}  TXT  ${address.proof}`);
	expect(route).toContain(hostOf(address));
});

it("serves one host over the loopback upstream and logs no request", async (ctx) => {
	const address = await approved(await newHome(ctx));
	const text = proxyConfiguration(address);
	expect(text.match(/^\S+ \{$/gmu)).toEqual([`https://${address.host} {`]);
	expect(text).toContain("reverse_proxy 127.0.0.1:4312");
	expect(text).toContain("exclude http.log http.handlers");
});

it("keeps the certificate volume and refuses a proxy that HoBo did not create", async (ctx) => {
	const home = await newHome(ctx);
	const address = await approved(home);
	const commands: string[][] = [];
	let existing = "a1 nod-old.example.test";
	const docker = async (...args: readonly string[]) => {
		commands.push([...args]);
		if (args[0] === "create") return "b2";
		return args.includes("name=^/nod-public-address$") ? existing : "";
	};
	await startProxy(home, address, docker);
	expect(commands.map(([name]) => name)).toEqual([
		"image",
		"ps",
		"create",
		"ps",
		"rm",
		"rename",
		"start",
	]);
	expect(commands[2]).toContain(
		"type=volume,source=nod-public-address,target=/data",
	);
	expect(commands[4]).toEqual(["rm", "--force", "a1"]);
	commands.length = 0;
	const offline = async (...args: readonly string[]) => {
		if (args[0] === "image" || args[0] === "pull") throw new Error("offline");
		return docker(...args);
	};
	await expect(startProxy(home, address, offline)).rejects.toThrow("offline");
	expect(commands).toEqual([]);
	existing = "a1 ";
	await expect(startProxy(home, address, docker)).rejects.toThrow(
		"HoBo did not create",
	);
	const directory = join(home, "local-containers", "nod-public-address");
	expect(await readFile(join(directory, "Caddyfile"), "utf8")).toBe(
		proxyConfiguration(address),
	);
	expect((await stat(directory)).mode & 0o777).toBe(0o755);
});

it("keeps a private certificate authority with the address", async (ctx) => {
	const home = await newHome(ctx);
	const acmeRoot = join(home, "root.pem");
	await writeFile(acmeRoot, authority.root);
	const address = await changeAddress(
		home,
		{
			baseDomain: "example.test",
			acmeDirectory: "https://ca.example.test/directory",
			acmeRoot,
		},
		free,
	);
	assert(address);
	expect(address.certificateAuthority?.root).toBe(authority.root);
	await saveAddress(home, address);
	const served = await approve(home, originOf(address));
	assert(served);
	expect(proxyConfiguration(served)).toContain(
		"acme_ca https://ca.example.test/directory",
	);
	const change = { baseDomain: "example.test" };
	expect(await changeAddress(home, change)).toEqual(address);
	expect(
		await changeAddress(home, { ...change, acmeDirectory: "" }),
	).not.toHaveProperty("certificateAuthority");
	const acmeDirectory = "https://ca.example.test/directory";
	await writeFile(acmeRoot, authority.root.replaceAll("\n", "\r\n"));
	expect(
		await changeAddress(home, { ...change, acmeDirectory, acmeRoot }),
	).toEqual(address);
	await writeFile(acmeRoot, authority.root.repeat(2));
	await expect(
		changeAddress(home, { ...change, acmeDirectory, acmeRoot }),
	).rejects.toThrow("one certificate");
	await expect(changeAddress(home, { acmeRoot }, free)).rejects.toThrow(
		"need --base-domain",
	);
});
