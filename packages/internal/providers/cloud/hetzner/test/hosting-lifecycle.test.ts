import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	type HttpTransport,
	parseResolveRequest,
	type ResolveRequest,
} from "@hobo/core";
import type { JsonValue } from "@hobo/core/json";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	createHetznerProvider,
	HETZNER_CLOUD_SERVER_PRODUCT_ID,
	hetznerResolvers,
} from "../src/index.js";

const PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-hetzner-cloud-servers.pact.json",
		import.meta.url,
	),
);
const PACT = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);

function serverResolver(token: string) {
	const found = hetznerResolvers({
		resolveCredential: async () => token,
	}).find((item) => item.productId === HETZNER_CLOUD_SERVER_PRODUCT_ID);
	if (!found) throw new Error("server resolver missing");
	return found;
}
const resolver = serverResolver("fixture-access");

const OWNER = `sha256:${"b".repeat(64)}`;

function request(
	physicalId?: string,
	desired: Record<string, JsonValue> = {},
): ResolveRequest {
	return parseResolveRequest({
		...observation(physicalId, desired),
		owner: OWNER,
	});
}

function observation(
	physicalId?: string,
	desired: Record<string, JsonValue> = {},
): ResolveRequest {
	return parseResolveRequest({
		ref: {
			slot: "service",
			productId: HETZNER_CLOUD_SERVER_PRODUCT_ID,
			logicalId: "api",
			...(physicalId === undefined ? undefined : { physicalId }),
		},
		desired: { name: "api", location: "fsn1", ...desired },
		credentialRef: "owner://HCLOUD_TOKEN",
	});
}

const RELABEL_LIFECYCLE: PactLifecycle = {
	initial: "absent",
	created: "created",
	creates: ["POST /v1/servers"],
	answers: {
		absent: {},
		created: {
			"GET /v1/servers/41":
				"read the created server 41 carrying its hosting labels",
		},
		relabelled: {
			"GET /v1/servers/41": "read server 41 after its labels were replaced",
		},
	},
	transitions: {
		"POST /v1/servers": "created",
		"PUT /v1/servers/41": "relabelled",
	},
};

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

function hetzner(lifecycle?: PactLifecycle): PactWorld {
	const world = pactBackedTransport(
		PACT,
		lifecycle === undefined ? undefined : { lifecycle },
	);
	worlds.push(world);
	return world;
}

function answeringBody(world: PactWorld, value: JsonValue): HttpTransport {
	return async (call) => ({
		...(await world.transport(call)),
		body: JSON.stringify(value),
	});
}

function sent(world: PactWorld): readonly string[] {
	return world.calls.map((call) => `${call.method} ${call.path}`);
}

describe("hosting identity and readiness", () => {
	it("does not create after an unparseable name discovery response", async () => {
		const api = hetzner();
		await expect(
			resolver.reconcile(request(), answeringBody(api, { servers: [null] })),
		).rejects.toThrow(/incomplete collection/i);
		expect(sent(api)).toEqual(["GET /v1/servers?name=api"]);
	});
	it("round-trips the artifact hash through bounded native labels", async () => {
		const artifactDigest = `sha256:${"a".repeat(64)}`;
		const desired = {
			artifactDigest,
			ownershipRef: `sha256:${"d".repeat(64)}`,
			serverType: "cx22",
			image: "ubuntu-24.04",
		};
		const api = hetzner(RELABEL_LIFECYCLE);
		const applied = await resolver.reconcile(
			request(undefined, desired),
			api.transport,
		);
		expect(applied.physicalId).toBe("41");
		expect(applied.outputs.operationConfirmed).toBe(false);
		const observed = await resolver.read?.(
			request("41", desired),
			api.transport,
		);
		expect(observed?.outputs).toMatchObject({
			artifactDigest,
			operationConfirmed: true,
		});
		await api.transport({
			method: "PUT",
			url: "https://api.hetzner.cloud/v1/servers/41",
			headers: {
				accept: "application/json",
				authorization: "Bearer fixture-access",
				"content-type": "application/json",
			},
			body: JSON.stringify({ labels: {} }),
		});
		expect(
			(await resolver.read?.(observation("41", desired), api.transport))
				?.outputs,
		).not.toHaveProperty("artifactDigest");
		expect(api.countCreates()).toBe(1);
	});
	it("keeps static catalog rates separate from verified billing evidence", () => {
		for (const capability of createHetznerProvider().capabilities)
			expect(
				capability.estimateCost({ port: capability.port }).pricingStatus,
			).toBe("estimate");
	});
	it("pins observation and deletion to the original physical resource", async () => {
		const api = hetzner();
		const pinned = request("31");
		expect((await resolver.read?.(pinned, api.transport))?.physicalId).toBe(
			"31",
		);
		await resolver.delete(pinned, api.transport);
		expect(sent(api)).toContain("DELETE /v1/servers/31");
		expect(sent(api).filter((call) => call.startsWith("DELETE"))).toEqual([
			"DELETE /v1/servers/31",
		]);
		expect(sent(api)).not.toContain("GET /v1/servers?name=api");
		expect((await resolver.read?.(pinned, api.transport))?.physicalId).toBe(
			"31",
		);
	});
	it("does not replace a missing pinned server by creating another", async () => {
		const api = hetzner();
		await expect(
			resolver.reconcile(request("29"), api.transport),
		).rejects.toThrow(/physical|pinned/i);
		expect(api.calls.map((call) => call.method)).not.toContain("POST");
	});
	it("rejects mismatched identity on a scoped read", async () => {
		const api = hetzner();
		await expect(
			resolver.read?.(
				request("17"),
				answeringBody(api, { server: { id: 18, name: "api" } }),
			),
		).rejects.toThrow(/identity|physical/i);
		expect(sent(api)).toEqual(["GET /v1/servers/17"]);
	});
	it.each([
		["21", "starting"],
		["17", "running"],
		["23", "unknown"],
	])(
		"exposes confirmed readiness only when running: server %s is %s",
		async (physicalId, status) => {
			const api = hetzner();
			const result = await resolver.read?.(request(physicalId), api.transport);
			expect(result?.outputs.status).toBe(status);
			expect(result?.outputs.ready).toBe(status === "running");
			expect(result?.outputs.operationConfirmed).toBe(status === "running");
		},
	);
	it("reports a token the pact does not record as a fidelity violation", async () => {
		const world = pactBackedTransport(PACT);
		await serverResolver("unrecorded-access")
			.read?.(request("17"), world.transport)
			.catch(() => undefined);
		expect(
			world.fidelityViolations().map((violation) => violation.kind),
		).toContain("header-mismatch");
	});
});
