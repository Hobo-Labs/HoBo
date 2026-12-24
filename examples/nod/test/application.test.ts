import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applicationStatus } from "@hobo/management/operations";
import { assert, expect, it, type TestContext } from "vitest";
import {
	localNodObserver,
	localObserver,
	parseContainers,
} from "../src/application.mts";
import nod from "../src/bindle.js";
import { revision } from "../src/images.js";

const scope = {
	tenant: "owner",
	project: "nod",
	environment: "local",
	resource: "server",
};
const names = Object.keys(nod.resources);
const labels = (value: string) =>
	`io.hobo.approval=sha256:1,org.opencontainers.image.revision=${value},com.docker.compose.depends_on=browser:service_healthy:false,model-api:service_healthy:false`;
type Containers = ReturnType<typeof parseContainers>;
const all = (State: string, Health: string): Containers =>
	names.map((Service) => ({
		Service,
		State,
		Health,
		Labels: Service === "server" ? labels(revision) : `test=${Service}`,
	}));
const healthy = all("running", "healthy");
const replace = (name: string, State: string, Health: string): Containers =>
	healthy.map((entry) =>
		entry.Service === name ? { ...entry, State, Health } : entry,
	);

async function listener({ onTestFinished }: TestContext) {
	const reply = { status: 401, reads: [] as string[] };
	const server = createServer((request, response) => {
		reply.reads.push(`${request.method} ${request.url}`);
		response
			.writeHead(reply.status, { "content-type": "application/json" })
			.end("{}");
	});
	await once(server.listen(0, "127.0.0.1"), "listening");
	onTestFinished(async () => {
		if (server.listening) await server[Symbol.asyncDispose]();
	});
	const address = server.address();
	assert(address instanceof Object);
	return { reply, port: address.port, server };
}
async function status(
	port: number,
	containers: Containers | Error,
	options: { confirmedByOwner?: boolean; dataPath?: string } = {},
) {
	const observer = localNodObserver({
		...options,
		port,
		scope,
		async containers() {
			if (containers instanceof Error) throw containers;
			return containers;
		},
	});
	const seen = await observer.observe(AbortSignal.timeout(5000));
	return applicationStatus(seen, Date.parse(observer.clock.now()));
}

it("asks for sign-in and reads only the session route until the owner confirms", async (ctx) => {
	const { port, reply } = await listener(ctx);
	expect(await status(port, healthy)).toMatchObject({
		state: "ready-for-sign-in",
		ownerAccess: "unknown",
		model: "unknown",
		open: `http://127.0.0.1:${port}`,
		faults: [],
	});
	expect(await status(port, healthy, { confirmedByOwner: true })).toMatchObject(
		{ state: "running", model: "owner-confirmed" },
	);
	expect(new Set(reply.reads)).toEqual(new Set(["GET /api/session"]));
});

it("names the browser and its recovery when only the browser is unhealthy", async (ctx) => {
	const { port } = await listener(ctx);
	for (const [state, health] of [
		["running", "unhealthy"],
		["restarting", ""],
		["exited", ""],
	] as const) {
		const seen = await status(port, replace("browser", state, health));
		expect(seen.state).toBe("degraded");
		expect(seen.next).toContain("Browser tasks cannot run");
		expect(seen.faults).toEqual([
			expect.objectContaining({
				reason: "service-unhealthy",
				service: "browser",
				correlationId: expect.stringMatching(/^[a-f0-9]{24}$/u),
			}),
		]);
	}
});

it("tells a start, a stop and an unexpected answer apart", async (ctx) => {
	const { port, reply, server } = await listener(ctx);
	reply.status = 200;
	expect((await status(port, healthy)).faults[0]?.reason).toBe(
		"unexpected-response",
	);
	await server[Symbol.asyncDispose]();
	expect((await status(port, replace("server", "created", ""))).state).toBe(
		"starting",
	);
	expect(await status(port, all("exited", ""))).toMatchObject({
		state: "stopped",
		open: null,
		faults: [],
	});
	expect((await status(port, all("created", ""))).state).toBe("starting");
	expect(await status(port, [])).toMatchObject({
		state: "stopped",
		faults: [],
	});
	expect((await status(port, new Error("no socket"))).state).toBe("unknown");
	expect((await status(port, healthy)).state).toBe("unknown");
});

it("does not call a reachable assistant stopped when its project has no containers", async (ctx) => {
	const { port } = await listener(ctx);
	expect(await status(port, [])).toMatchObject({
		state: "unknown",
		install: "unknown",
	});
});

it("reports the revision that runs, not the one checked out", async (ctx) => {
	const { port } = await listener(ctx);
	const older = "a".repeat(40);
	const running = (Labels: string) =>
		healthy.map((entry) =>
			entry.Service === "server" ? { ...entry, Labels } : entry,
		);
	expect((await status(port, healthy)).revision).toBe(revision);
	expect(await status(port, running(labels(older)))).toMatchObject({
		revision: older,
		state: "ready-for-sign-in",
	});
	expect(
		(await status(port, running("org.opencontainers.image.version=latest")))
			.state,
	).toBe("unknown");
});

it("keeps every fact without evidence unknown", async (ctx) => {
	const { port } = await listener(ctx);
	for (const containers of [
		new Error("docker is not available"),
		healthy.slice(1),
		replace("server", "running", ""),
	]) {
		const seen = await status(port, containers, {
			dataPath: fileURLToPath(new URL("absent", import.meta.url)),
		});
		expect(seen.state).toBe("unknown");
		expect(seen.install).toBe("unknown");
		for (const missing of ["disk", "cpuPercent", "stoppedCharges", "update"])
			expect(seen).not.toHaveProperty(missing);
	}
});

it("measures the disk that holds the data", async (ctx) => {
	const { port } = await listener(ctx);
	const { disk } = await status(port, healthy, { dataPath: tmpdir() });
	expect(disk?.totalMiB).toBeGreaterThan(0);
	expect(disk?.usedMiB).toBeLessThanOrEqual((disk?.totalMiB ?? 0) + 1);
});

it("reads both container list formats and keeps only what it needs", () => {
	const row = {
		Service: "browser",
		State: "running",
		Health: "healthy",
		Labels: labels(revision),
		Image: `sha256:${"a".repeat(64)}`,
		Command: "private command",
	};
	const { Command: _command, Image: _image, ...kept } = row;
	const expected = [kept];
	expect(parseContainers(`${JSON.stringify(row)}\n`)).toEqual(expected);
	expect(parseContainers(JSON.stringify([row]))).toEqual(expected);
	expect(parseContainers("")).toEqual([]);
	expect(() => parseContainers('{"Service":"browser"}')).toThrow("unreadable");
});

it("exports the observer that the owner's page loads", async () => {
	const observer = localObserver({
		scope,
		project: "hobo-absent",
		confirmedByOwner: false,
		port: 1,
	});
	const seen = await observer.observe(AbortSignal.timeout(5000));
	expect(seen).toMatchObject({ scope, reachability: "unreachable" });
});
