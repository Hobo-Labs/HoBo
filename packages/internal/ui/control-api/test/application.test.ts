import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApplicationObservation } from "@hobo/management/operations";
import { expect, it, type TestContext } from "vitest";
import { createControlApiServer, type OperationsMount } from "../src/index.js";

const now = 1_800_000_000_000;
const owners = ["first", "second"] as const;
type Handler = NonNullable<Awaited<ReturnType<OperationsMount["resolve"]>>>;
type Owner = (typeof owners)[number];

function observation(owner: Owner): ApplicationObservation {
	return {
		scope: {
			tenant: owner,
			project: "assistant",
			environment: "prod",
			resource: "server",
		},
		name: `Assistant ${owner}`,
		revision: "r1",
		evidenceRef: `probe-${owner}`,
		observedAtMs: now - 1000,
		install: "complete",
		reachability: "reachable",
		ownerAccess: "unknown",
		model: "unknown",
		tls: "valid",
		address: `https://${owner}.example.org`,
		services: [{ name: "server", state: "healthy", dependsOn: [] }],
		logs: [],
		guides: [],
	};
}

async function fixture({ onTestFinished }: TestContext) {
	const seen = { first: observation("first"), second: observation("second") };
	const state = {
		seen,
		intents: [] as string[],
		reads: 0,
		afterRead: (): void | Promise<void> => {},
		status: "observed",
		revoked: false,
	};
	const session = (req: IncomingMessage) =>
		owners.find((owner) => req.headers.authorization === owner);
	const operations: OperationsMount = {
		async resolve(req) {
			const owner = session(req);
			if (!owner || state.revoked) return;
			const scope = observation(owner).scope;
			return Object.assign(
				async (input: Parameters<Handler>[0]) => {
					state.intents.push(JSON.stringify(input));
					if (state.status !== "observed") return { status: state.status };
					return {
						status: state.status,
						scope,
						fact: {
							condition: "healthy",
							revision: "r1",
							rollbackRef: "r0",
							observedAtMs: now - 1000,
							evidenceRef: "probe",
						},
					};
				},
				{
					application: {
						clock: { now: () => new Date(now).toISOString() },
						timeoutMs: 200,
						async observe() {
							state.reads++;
							await state.afterRead();
							return state.seen[owner];
						},
					},
				},
			);
		},
	};
	const hoboHome = await mkdtemp(join(tmpdir(), "capi-application-"));
	const server = await createControlApiServer({ hoboHome, operations });
	onTestFinished(async () => {
		await server.close();
		await rm(hoboHome, { recursive: true, force: true });
	});
	const read = (owner: string, accept = "text/html") =>
		fetch(`${server.url}/v1/operations`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept,
				authorization: owner,
			},
			body: '{"intent":"status"}',
		});
	return { state, read };
}
async function body(response: Response) {
	return (await response.text()).replaceAll("&quot;", '"');
}

it("shows each owner only their own application", async (ctx) => {
	const { read, state } = await fixture(ctx);
	for (const [owner, other] of [
		["first", "second"],
		["second", "first"],
	] as const) {
		const text = await body(await read(owner));
		expect(text).toContain('"state":"ready-for-sign-in"');
		expect(text).toContain(`https://${owner}.example.org`);
		expect(text).not.toContain(other);
	}
	expect((await read("stranger")).status).toBe(403);
	state.seen.first = state.seen.second;
	const crossed = await read("first");
	expect(crossed.status).toBe(403);
	expect(await crossed.text()).not.toContain("second");
});

it("withholds the application when access ends during the read", async (ctx) => {
	const { read, state } = await fixture(ctx);
	state.afterRead = () => {
		state.revoked = true;
	};
	const response = await read("first");
	expect(response.status).toBe(403);
	expect(await response.text()).not.toContain("example.org");
});

it("reports a failed, invalid or superseded observation as unavailable without its details", async (ctx) => {
	const { read, state } = await fixture(ctx);
	const good = state.seen.first;
	state.seen.first = { ...good, revision: "r2" };
	expect(await body(await read("first"))).toContain('"application":null');
	state.seen.first = { ...good, address: "https://owner:pass@example.org" };
	expect(await body(await read("first"))).toContain('"application":null');
	state.seen.first = good;
	state.afterRead = () => {
		throw new Error("private provider details");
	};
	const failed = await body(await read("first"));
	expect(failed).toContain('"application":null');
	expect(failed).not.toContain("private provider details");
});

it("only reads when the page refreshes", async (ctx) => {
	const { read, state } = await fixture(ctx);
	for (let refresh = 0; refresh < 3; refresh++) await read("first");
	expect(state.reads).toBe(3);
	expect(new Set(state.intents)).toEqual(new Set(['{"intent":"status"}']));
	const json = await (await read("first", "application/json")).json();
	expect(json).not.toHaveProperty("application");
	expect(state.reads).toBe(3);
});

it("reports a probe that never answers as unknown", async (ctx) => {
	const { read, state } = await fixture(ctx);
	state.afterRead = () => new Promise(() => {});
	const response = await read("first");
	expect(response.status).toBe(200);
	expect(await body(response)).toContain('"application":null');
});

it("does not report a failed recheck as lost access", async (ctx) => {
	const { read, state } = await fixture(ctx);
	state.afterRead = () => {
		state.status = "unavailable";
	};
	const response = await read("first");
	expect(response.status).toBe(503);
	expect(await response.text()).not.toContain("example.org");
});
