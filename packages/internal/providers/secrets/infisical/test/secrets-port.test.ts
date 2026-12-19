import { parseSecretRef } from "@hobo/secrets-locators";
import type { PactDocument } from "@hobo/testing-contract-harness";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	createInfisicalClient,
	createInfisicalSecretsPort,
	oidcAuth,
	parseInfisicalBinding,
} from "../src/index.js";
import {
	loadInfisicalPact,
	type PactReplay,
	pactReplays,
	stateLifecycle,
} from "./support/pact-world.js";

const scope = {
	projectId: "proj-1",
	environment: "prod",
	secretPath: "/hobo-ci-relay",
};
const JWT = "fixture-header.fixture-payload.fixture-signature";
const CREATE = "POST /api/v4/secrets/HOBO_CI_WEBHOOK_SECRET";
const NAMES =
	"GET /api/v4/secrets?projectId=proj-1&environment=prod&secretPath=%2Fhobo-ci-relay&viewSecretValue=false&recursive=false&expandSecretReferences=false&includeImports=false";

let apiPact: PactDocument;
const replays = pactReplays(() => apiPact);

beforeAll(async () => {
	apiPact = await loadInfisicalPact("InfisicalApi");
});

afterEach(() => replays.assertHonoured());

function port(replay: PactReplay, identityId = "relay-identity") {
	return createInfisicalSecretsPort({
		client: createInfisicalClient({
			binding: parseInfisicalBinding({
				siteUrl: "https://infisical.example.test",
				...scope,
			}),
			auth: oidcAuth({ identityId, jwt: async () => JWT }),
			fetch: replay.fetch,
			sleep: async () => {},
		}),
	});
}

function claimReplay() {
	return replays.open({
		lifecycle: stateLifecycle(
			"absent",
			{
				created: {
					[NAMES]: "list secret names once HOBO_CI_WEBHOOK_SECRET was created",
				},
			},
			{ [CREATE]: "created" },
		),
	});
}

describe("the infisical SecretsPort", () => {
	it("has the infisical kind and a reference-only valueRef", async () => {
		const relay = port(replays.open());
		expect(relay.kind).toBe("infisical");
		const result = await relay.access("HOBO_CI_PUBLIC_URL");
		expect(result).toEqual({
			status: "ok",
			valueRef: "infisical://proj-1/prod/hobo-ci-relay/HOBO_CI_PUBLIC_URL",
			material: "https://ci.example.com",
			versionId: "1",
			source: "provider-federation",
		});
		if (result.status === "ok") {
			expect(parseSecretRef(result.valueRef).scheme).toBe("infisical");
			expect(result.valueRef).not.toContain(result.material ?? "-");
		}
	});

	it("denies instead of throwing on a read failure", async () => {
		expect(await port(replays.open()).access("MISSING")).toMatchObject({
			status: "denied",
			code: "secret-not-found",
		});
		expect(
			await port(replays.open(), "unknown-identity").access("X"),
		).toMatchObject({
			status: "denied",
			code: "infisical-login-denied",
		});
	});

	it("writes a new and an existing secret and reads versions back", async () => {
		const writer = port(replays.open());
		expect(
			await writer.put("HOBO_CI_WEBHOOK_SECRET", "fixture-webhook-value"),
		).toEqual({ versionId: "1" });
		expect(await writer.put("HOBO_CI_GITHUB_APP_ID", "123456")).toEqual({
			versionId: "2",
		});
		expect(
			await writer.accessVersion("HOBO_CI_GITHUB_APP_ID", "1"),
		).toMatchObject({
			material: "100000",
			versionId: "1",
		});
		expect(await writer.listVersions("HOBO_CI_PUBLIC_URL")).toEqual(["1"]);
		expect(
			await writer.accessVersion("HOBO_CI_GITHUB_APP_ID", "v1"),
		).toMatchObject({
			status: "denied",
			code: "secret-version-not-found",
		});
	});

	it("cannot write through the relay's read-only identity", async () => {
		await expect(
			port(replays.open()).put("READ_ONLY_DENIED", "fixture-value"),
		).rejects.toMatchObject({ code: "forbidden" });
	});
});

describe("the infisical SecretsPort's create-only claim", () => {
	it("creates a key only once: a second create-only sees the first", async () => {
		const deploy = port(claimReplay());
		expect(
			await deploy.createOnly?.(
				"HOBO_CI_WEBHOOK_SECRET",
				"fixture-webhook-value",
			),
		).toEqual({ created: true, versionId: "1" });
		expect(
			await deploy.createOnly?.(
				"HOBO_CI_WEBHOOK_SECRET",
				"fixture-second-value",
			),
		).toEqual({ created: false });
		expect(await deploy.access("HOBO_CI_WEBHOOK_SECRET")).toMatchObject({
			material: "fixture-webhook-value",
		});
	});

	it("lets exactly one of two racing create-only calls win", async () => {
		const replay = claimReplay();
		const values = ["fixture-webhook-value", "fixture-second-value"] as const;
		const results = await Promise.all(
			values.map((value) =>
				port(replay).createOnly?.("HOBO_CI_WEBHOOK_SECRET", value),
			),
		);
		expect(results.filter((result) => result?.created)).toHaveLength(1);
		const winner = values[results.findIndex((result) => result?.created)];
		expect(await port(replay).access("HOBO_CI_WEBHOOK_SECRET")).toMatchObject({
			material: winner,
		});
	});

	it("refuses a rejected create when the key does not exist", async () => {
		await expect(
			port(replays.open()).createOnly?.("MISSING", "fixture-value"),
		).rejects.toMatchObject({ code: "rejected" });
	});

	it("cannot claim through the relay's read-only identity", async () => {
		await expect(
			port(replays.open()).createOnly?.("READ_ONLY_DENIED", "fixture-value"),
		).rejects.toMatchObject({ code: "forbidden" });
	});
});
