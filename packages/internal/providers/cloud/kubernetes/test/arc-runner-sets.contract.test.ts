import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isJsonArray, isJsonObject, type JsonObject } from "@hobo/core/json";
import {
	type PactInteraction,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	type ArcRunnerSetClient,
	createArcRunnerSetClient,
	KubernetesProviderError,
} from "../src/index.js";

const API_SERVER_URL = "https://arc.cluster.example.test:6443";
const TOKEN = "synthetic-arc-bearer-token-0123456789abcdef";
const READONLY_TOKEN = "synthetic-arc-readonly-token-0123456789abcdef";
const JOBS = "POST /apis/batch/v1/namespaces/arc-runners/jobs";

const PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-kubernetes-arc-runner-sets.pact.json",
		import.meta.url,
	),
);
const RAW_PACT = JSON.parse(readFileSync(PACT_PATH, "utf8"));
const PACT = parsePactDocument(RAW_PACT, PACT_PATH);

const PREWARM_JOB_LIFECYCLE: PactLifecycle = {
	initial: "absent",
	created: "present",
	creates: [JOBS],
	identity: "client-supplied",
	answers: {
		present: {
			[JOBS]:
				"report AlreadyExists when that commit's prewarm Job is already there",
		},
	},
	transitions: { [JOBS]: "present" },
};

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

function interaction(fragment: string): PactInteraction {
	const found = PACT.interactions.find((entry) =>
		entry.description.includes(fragment),
	);
	if (found === undefined) throw new Error(`no interaction ${fragment}`);
	return found;
}

function replaying(
	options: Readonly<{ lifecycle?: PactLifecycle; bearerToken?: string }> = {},
) {
	const world = pactBackedTransport(
		PACT,
		options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle },
	);
	worlds.push(world);
	return {
		world,
		client: createArcRunnerSetClient({
			transport: world.transport,
			apiServerUrl: API_SERVER_URL,
			bearerToken: options.bearerToken ?? TOKEN,
		}),
	};
}

function objectBody(entry: PactInteraction): JsonObject {
	if (!isJsonObject(entry.request.body))
		throw new Error(`${entry.description} carries no object body`);
	return entry.request.body;
}

function arrayBody(entry: PactInteraction) {
	if (!isJsonArray(entry.request.body))
		throw new Error(`${entry.description} carries no array body`);
	return entry.request.body;
}

function sent(world: PactWorld, entries: readonly PactInteraction[]): void {
	expect(
		world.calls.map((call) => ({
			method: call.method,
			path: call.path,
			body: call.body,
		})),
	).toEqual(
		entries.map((entry) => ({
			method: entry.request.method,
			path: entry.request.path,
			body: entry.request.body,
		})),
	);
}

async function refusal(
	run: (client: ArcRunnerSetClient) => Promise<object | undefined>,
	bearerToken?: string,
) {
	const { client } = replaying(
		bearerToken === undefined ? {} : { bearerToken },
	);
	const error = await run(client).then(
		() => undefined,
		(caught) => caught,
	);
	expect(error).toBeInstanceOf(KubernetesProviderError);
	return error instanceof KubernetesProviderError ? error : undefined;
}

describe("ARC runner-set apiserver contract", () => {
	it("records where and when the surface was checked", () => {
		expect(RAW_PACT.metadata.source.url).toBe(
			"https://kubernetes.io/docs/reference/kubernetes-api/",
		);
		expect(RAW_PACT.metadata.source.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
		expect(PACT.interactions.length).toBeGreaterThan(0);
	});

	it("lists the runner scale sets in a namespace", async () => {
		const entry = interaction("list the runner scale sets");
		const { client, world } = replaying();
		const list = await client.listRunnerSets("arc-runners");
		sent(world, [entry]);
		expect(list).toEqual(entry.response.body);
	});

	it("reads one runner scale set, and reads NotFound as absent", async () => {
		const found = interaction("read one runner scale set");
		const gone = interaction("NotFound for a scale set");
		const { client, world } = replaying();
		expect(await client.readRunnerSet("arc-runners", "hobo-trunk")).toEqual(
			found.response.body,
		);
		expect(
			await client.readRunnerSet("arc-runners", "hobo-gone"),
		).toBeUndefined();
		sent(world, [found, gone]);
	});

	it("sends the JSON patch with the json-patch media type", async () => {
		const entry = interaction("JSON-patch the node caches");
		const { client, world } = replaying();
		const patched = await client.patchRunnerSet(
			"arc-runners",
			"hobo-trunk",
			arrayBody(entry),
		);
		sent(world, [entry]);
		expect(world.calls[0]?.headers?.["Content-Type"]).toBe(
			"application/json-patch+json",
		);
		expect(patched).toEqual(entry.response.body);
	});

	it("reads a failed resourceVersion test as a conflict to retry", async () => {
		const entry = interaction("resourceVersion test no longer holds");
		const error = await refusal((client) =>
			client.patchRunnerSet("arc-runners", "hobo-trunk", arrayBody(entry)),
		);
		expect(error?.code).toBe("PROVISIONING_CONFLICT");
	});

	it("maps Forbidden to an auth failure without echoing the subject", async () => {
		const entry = interaction("not authorized");
		const error = await refusal(
			(client) =>
				client.patchRunnerSet("arc-runners", "hobo-trunk", arrayBody(entry)),
			READONLY_TOKEN,
		);
		expect(error?.code).toBe("PROVIDER_AUTH_FAILED");
		expect(error?.message).not.toContain(READONLY_TOKEN);
	});

	it("creates the prewarm Job, and reads AlreadyExists as already done", async () => {
		const create = interaction("create the store prewarm Job");
		const again = interaction("AlreadyExists");
		const { client, world } = replaying({ lifecycle: PREWARM_JOB_LIFECYCLE });
		expect(await client.createJob("arc-runners", objectBody(create))).toBe(
			"created",
		);
		expect(await client.createJob("arc-runners", objectBody(again))).toBe(
			"exists",
		);
		sent(world, [create, again]);
		expect(world.countCreates()).toBe(2);
	});

	it("lists a scale set's prewarm Jobs by label selector", async () => {
		const entry = interaction("prewarm Jobs by label");
		const { client, world } = replaying();
		const list = await client.listJobs(
			"arc-runners",
			"hobo.ci/store-prewarm=hobo-trunk",
		);
		sent(world, [entry]);
		expect(list).toEqual(entry.response.body);
	});

	it("reports a bearer token the pact does not record as a fidelity violation", async () => {
		const world = pactBackedTransport(PACT);
		await createArcRunnerSetClient({
			transport: world.transport,
			apiServerUrl: API_SERVER_URL,
			bearerToken: "synthetic-arc-unrecorded-token",
		}).listRunnerSets("arc-runners");
		expect(
			world.fidelityViolations().map((violation) => violation.kind),
		).toEqual(["header-mismatch"]);
	});

	it("reports a patch body the pact does not record as a fidelity violation", async () => {
		const world = pactBackedTransport(PACT);
		await createArcRunnerSetClient({
			transport: world.transport,
			apiServerUrl: API_SERVER_URL,
			bearerToken: TOKEN,
		})
			.patchRunnerSet("arc-runners", "hobo-trunk", [
				{ op: "test", path: "/metadata/resourceVersion", value: "1" },
			])
			.catch(() => undefined);
		expect(
			world.fidelityViolations().map((violation) => violation.kind),
		).toEqual(["body-mismatch"]);
	});

	it("refuses names that would leave the runner-set routes before any call", async () => {
		const { client, world } = replaying();
		for (const attempt of [
			() => client.readRunnerSet("arc-runners", "../../../api/v1/secrets"),
			() => client.readRunnerSet("kube-system/secrets", "x"),
			() => client.listJobs("ARC", "a=b"),
		]) {
			const error = await attempt().then(
				() => undefined,
				(caught) => caught,
			);
			expect(error).toBeInstanceOf(KubernetesProviderError);
			expect(
				error instanceof KubernetesProviderError ? error.code : undefined,
			).toBe("ROUTE_REFUSED");
		}
		expect(world.calls).toEqual([]);
	});

	it("refuses a cleartext apiserver before a token is sent", () => {
		const world = pactBackedTransport(PACT);
		worlds.push(world);
		expect(() =>
			createArcRunnerSetClient({
				transport: world.transport,
				apiServerUrl: "http://arc.cluster.example.test:6443",
				bearerToken: TOKEN,
			}),
		).toThrow(KubernetesProviderError);
		expect(world.calls).toEqual([]);
	});
});
