import { createServer, request } from "node:https";
import { create } from "@bufbuild/protobuf";
import { toBinary } from "@hobo/core/protobuf";
import { openSqlite } from "@hobo/core/sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	type ParsedHostLease,
	parseHostLease,
} from "../src/_generated/cue/management/parse.js";
import { HostLeaseSchema } from "../src/_generated/operations_pb.js";
import {
	heartbeatEndpoint,
	maintainHeartbeat,
	sendHeartbeat,
} from "../src/operations/host-channel.js";
import { HostController, inspectLocalHost } from "../src/operations.js";
import { close, listen, type Pair, selfSigned } from "./support/tls.js";

const scope = { tenant: "alpha", host: "work", principal: "operator" };
const pairs: Record<string, Pair> = {};
let server: ReturnType<typeof heartbeatEndpoint>;
let origin: URL;
let controller: HostController;
let lease: ParsedHostLease;
const db = openSqlite(":memory:");

function pair(name: string): Pair {
	const found = pairs[name];
	if (!found) throw new Error(`No certificate for ${name}`);
	return found;
}

const client = (name: string) => ({ ...pair(name), ca: pair("server").cert });

beforeAll(async () => {
	pairs.server = selfSigned("controller", "subjectAltName=IP:127.0.0.1");
	for (const name of ["work", "stranger", "unknown"])
		pairs[name] = selfSigned(name, "extendedKeyUsage=clientAuth");
	const sample = inspectLocalHost(".", false);
	controller = new HostController(db, () => true);
	const enrolled = controller.change(
		scope,
		controller.review(scope, "enroll", sample, sample),
		sample,
		sample,
	);
	if (!enrolled) throw new Error("Enrollment failed");
	lease = enrolled;
	const credentials = {
		...pair("server"),
		ca: `${pair("work").cert}${pair("stranger").cert}`,
	};
	server = controller.endpoint(credentials, (certificate) =>
		certificate.subject === "CN=work" ? scope : undefined,
	);
	origin = new URL(`https://127.0.0.1:${await listen(server)}`);
});

afterAll(async () => {
	await close(server);
	db.close();
});

type Wire = Readonly<{
	method?: string;
	path?: string;
	headers?: Record<string, string | number>;
	body?: Uint8Array;
}>;

function post(wire: Wire = {}, target = origin) {
	const body =
		wire.body ?? toBinary(HostLeaseSchema, create(HostLeaseSchema, lease));
	return new Promise<number | undefined>((resolve, reject) => {
		const outgoing = request(
			new URL(wire.path ?? "/v1/hosts/heartbeat", target),
			{
				...client("work"),
				agent: false,
				method: wire.method ?? "POST",
				headers: {
					"content-type": "application/x-protobuf",
					"content-length": body.byteLength,
					...wire.headers,
				},
			},
			(response) => {
				response.resume();
				response.on("end", () => resolve(response.statusCode));
			},
		);
		outgoing.on("error", reject);
		outgoing.end(body);
	});
}

it("records a heartbeat only for the enrolled host that holds the certificate", async () => {
	const send = (name: string, input = lease) =>
		HostController.sendHeartbeat(client(name), origin, input);
	expect(controller.status(scope).automation).toBe("unavailable");
	expect(await send("stranger")).toBe("refused");
	expect(await send("unknown")).toBe("unavailable");
	for (const claim of [
		{ tenant: "beta" },
		{ host: "elsewhere" },
		{ principal: "guest" },
		{ generation: lease.generation + 1 },
	])
		expect(await send("work", parseHostLease({ ...lease, ...claim }))).toBe(
			"refused",
		);
	expect(controller.status(scope).automation).toBe("unavailable");
	expect(await send("work")).toBe("accepted");
	expect(controller.status(scope).automation).toBe("available");
});

it.each<[string, Wire]>([
	["another method", { method: "PUT" }],
	["another path", { path: "/v1/hosts/heartbeat?again" }],
	["another media type", { headers: { "content-type": "application/json" } }],
	["an empty body", { body: new Uint8Array() }],
	["an oversized body", { body: new Uint8Array(1025) }],
	["a malformed lease", { body: Uint8Array.of(255, 255, 255) }],
])("refuses %s before it reaches the controller", async (_name, wire) => {
	expect(await post(wire)).toBe(403);
});

it("reports a controller fault as unavailable, not as a revoked host", async () => {
	const failing = heartbeatEndpoint(
		{ ...pair("server"), ca: pair("work").cert },
		() => scope,
		() => lease,
		() => {
			throw new Error("Database is locked");
		},
	);
	try {
		const target = new URL(`https://127.0.0.1:${await listen(failing)}`);
		expect(await post({}, target)).toBe(503);
		expect(await sendHeartbeat(client("work"), target, lease)).toBe(
			"unavailable",
		);
	} finally {
		await close(failing);
	}
});

it("treats a response cut short as unavailable", async () => {
	const cutting = createServer(pair("server"), (_request, response) => {
		response.writeHead(403, { "content-length": 10 });
		response.write("cut", () => response.destroy());
	});
	try {
		const target = new URL(`https://127.0.0.1:${await listen(cutting)}`);
		expect(await sendHeartbeat(client("work"), target, lease)).toBe(
			"unavailable",
		);
	} finally {
		await close(cutting);
	}
});

it.each([
	"http://127.0.0.1/",
	"https://user@127.0.0.1/",
	"https://:secret@127.0.0.1/",
	"https://127.0.0.1/base",
	"https://127.0.0.1/?query",
	"https://127.0.0.1/#fragment",
])("sends no credentials to %s", async (target) => {
	await expect(
		sendHeartbeat(client("work"), new URL(target), lease),
	).rejects.toThrow(/trusted HTTPS controller origin/);
});

it("keeps contact until it is stopped and ends on a revoked lease", async () => {
	const stop = new AbortController();
	const running = maintainHeartbeat(client("work"), origin, lease, stop.signal);
	await expect
		.poll(() => controller.status(scope).automation)
		.toBe("available");
	stop.abort();
	expect(await running).toBe("stopped");
	expect(
		await maintainHeartbeat(
			client("work"),
			origin,
			parseHostLease({ ...lease, generation: lease.generation + 1 }),
			new AbortController().signal,
		),
	).toBe("refused");
});
