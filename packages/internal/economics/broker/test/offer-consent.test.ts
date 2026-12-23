import type { JsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import { createBroker } from "../src/broker.js";
import { createBrokerHttpHandler } from "../src/http.js";
import {
	buildDeploymentRequestFromParts,
	createLocalHostCatalog,
	decodeBindleDeploymentRequest,
	encodeBindleDeploymentRequest,
	generateResolutionSigningKey,
	LOCAL_HOST_PROVIDER_ID,
	parseBindleDeploymentRequest,
	resolveBindleDeployment,
	verifyResolution,
} from "../src/index.js";
import { contentHashOf } from "../src/yard-placement/types.js";
import { approveLocalHosting } from "./helpers/local-hosting.js";
import { placementYard } from "./support/placement-yard.js";

const digest = (fill: string) => `sha256:${fill.repeat(64)}`;
const consent = {
	offerDigest: digest("a"),
	topologyDigest: digest("b"),
	resolutionDigest: digest("c"),
	catalogDigest: digest("d"),
	acceptanceDigest: digest("e"),
};
const { acceptanceDigest: _omitted, ...incomplete } = consent;
const refused: readonly (readonly [string, JsonObject | null | string])[] = [
	["a missing digest", incomplete],
	["a value that is not a digest", { ...consent, offerDigest: "sha256:ab" }],
	["a claim link", { ...consent, claimUrl: "https://claim.example.invalid/x" }],
	["null", null],
	["text", consent.offerDigest],
];

const signingKey = generateResolutionSigningKey();
const broker = () =>
	createBroker({
		trustCallerEstimates: true,
		stationId: "station:test",
		railHash: digest("0"),
		signingKey,
		policies: {
			schemaVersion: "hobo.broker/v1",
			brokerId: "broker:test",
			placementPolicies: [
				{ id: "default", scopeKind: "bindle", objective: "min-cost" },
			],
			billing: {
				quota: "deployments/day",
				quotaUsed: 0,
				quotaLimit: 10,
				budgetUsd: 100,
				spendCapUsd: 10,
			},
			delivery: { reconcilerMode: "conductor", syncMode: "manual" },
		},
		catalog: {
			catalogHash: "sha256:catalog",
			definitions: () => [
				{
					id: "host:http",
					providerId: "host",
					port: "http",
					features: [],
					regions: ["us"],
					cost: { sku: "svc", unit: "hour", marginalPrice: "0.01" },
					satisfies: () => ({ kind: "full" }),
				},
			],
		},
	});
const request = {
	schemaVersion: "hobo.broker/v1",
	requestId: "request-1",
	scope: { bindleId: "shop" },
	requirements: [{ resourceId: "api", port: "http", features: [] }],
	spendEstimateUsd: 0,
};
const yardRequest = () =>
	buildDeploymentRequestFromParts({
		bindleName: "shop",
		yard: placementYard("yard:local-main", LOCAL_HOST_PROVIDER_ID),
		resources: [],
		consent,
	});

describe("accepted offer digests on a resolution", () => {
	it("signs the digests into the receipt and records them with the decision", async () => {
		const { receipt, signature, events } = await broker().resolve({
			...request,
			consent,
		});
		if (!receipt || !signature) throw new Error("expected a signed receipt");
		expect(receipt.consent).toEqual(consent);
		expect(
			events.find(({ type }) => type === "broker.Resolved")?.data,
		).toMatchObject({ consent });
		expect(verifyResolution(receipt, signature, signingKey.publicKeyPem)).toBe(
			true,
		);
		expect(
			verifyResolution(
				{ ...receipt, consent: { ...consent, offerDigest: digest("f") } },
				signature,
				signingKey.publicKeyPem,
			),
		).toBe(false);
	});

	it("leaves a resolution without an offer unchanged", async () => {
		expect((await broker().resolve(request)).receipt).not.toHaveProperty(
			"consent",
		);
	});

	it.each(refused)("refuses %s", async (_name, value) => {
		await expect(
			broker().resolve({ ...request, consent: value }),
		).rejects.toMatchObject({ code: "invalid-request" });
		expect(() =>
			parseBindleDeploymentRequest({ ...yardRequest(), consent: value }),
		).toThrow(/consent/u);
	});

	it("keeps the digests through HTTP delivery and refuses altered ones", async () => {
		const handle = createBrokerHttpHandler(broker());
		const resolved = await handle({
			method: "POST",
			path: "/broker/resolve",
			body: { ...request, consent },
		});
		const receipt = resolved.body.receipt as JsonObject;
		const deliver = (value: JsonObject) =>
			handle({
				method: "POST",
				path: "/broker/deliver",
				body: { ...receipt, consent: value },
			});
		expect((await deliver(incomplete)).status).toBe(400);
		expect(
			(await deliver({ ...consent, offerDigest: digest("f") })).status,
		).not.toBe(200);
		expect((await deliver(consent)).status).toBe(200);
	});
});

describe("accepted offer digests on a Yard placement", () => {
	it("survive the binary request codec", () => {
		const input = yardRequest();
		expect(
			decodeBindleDeploymentRequest(encodeBindleDeploymentRequest(input)),
		).toEqual(input);
	});

	it("binds the digests to the request digest, receipt and event", async () => {
		const input = yardRequest();
		const { consent: _consent, ...unbound } = input;
		let authorized = "";
		const result = await resolveBindleDeployment(input, {
			brokerId: "broker:test",
			catalog: createLocalHostCatalog(),
			authorizeLocalHosting: (context) => {
				authorized = context.requestDigest;
				return approveLocalHosting(context);
			},
		});
		expect(authorized).toBe(contentHashOf(input));
		expect(authorized).not.toBe(contentHashOf(unbound));
		const receipt = result.receipt;
		if (!receipt) throw new Error("expected a receipt");
		expect(receipt.consent).toEqual(consent);
		const { contentHash, ...body } = receipt;
		expect(contentHash).toBe(contentHashOf(body));
		expect(
			result.events.find(({ type }) => type === "yard.PlacementResolved")?.data,
		).toMatchObject({ receipt: { consent } });
	});
});
