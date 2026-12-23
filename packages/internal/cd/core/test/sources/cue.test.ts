import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { create, type JsonValue, toJson } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	ArtifactKind,
	AssemblyRule,
	BuildSourceRecordSchema,
	SubscriptionKind,
	SubscriptionRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import {
	createBuildSources,
	createSubscriptionDrivers,
	parseBuildSource,
} from "../../src/sources/index.js";
import { isRecord } from "../../src/sources/json.js";
import { OCI_FIXTURES } from "../../src/testing/sources/oci-fixtures.js";
import {
	asLedger,
	clock,
	context,
	FakeAuthorizer,
	FakeLedger,
	FakeProvenance,
	FixtureTransport,
	MemoryEventStore,
	StaticCredentials,
	TENANT,
} from "../../src/testing/sources/support.js";
import { fakeRegistrySources as registrySources } from "./fake-registry.js";

const here = dirname(fileURLToPath(import.meta.url));
const schema = resolve(here, "../../data-models/sources.cue");

function findCue(): string | undefined {
	try {
		execFileSync("cue", ["version"], { stdio: "ignore" });
		return "cue";
	} catch {
		return undefined;
	}
}

const cue = findCue();
const scratch = mkdtempSync(join(tmpdir(), "hobo-cd-sources-cue-"));
let written = 0;

function vets(definition: string, value: JsonValue): boolean {
	if (!cue) throw new Error("cue binary not found (run `mise install`)");
	written += 1;
	const file = join(scratch, `value-${written}.json`);
	writeFileSync(file, JSON.stringify(value));
	try {
		execFileSync(cue, ["vet", "-d", definition, schema, file], {
			stdio: "pipe",
		});
		return true;
	} catch {
		return false;
	}
}

const image = create(SubscriptionRecordSchema, {
	name: "image",
	kind: SubscriptionKind.OCI_REPOSITORY,
	locator: "registry.example.com/team/app",
	requireProvenance: true,
	trustedBuilderIds: ["https://ci.example/builder"],
});

function parsedJson(record: Parameters<typeof parseBuildSource>[0]): JsonValue {
	const parsed = parseBuildSource(record, "ops@acme", registrySources);
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.reasons));
	return toJson(BuildSourceRecordSchema, parsed.value);
}

describe("sources.cue", () => {
	it("vets every normalized source the parser returns", () => {
		const records = [
			create(BuildSourceRecordSchema, {
				name: "app",
				bindle: "web",
				subscriptions: [image],
			}),
			create(BuildSourceRecordSchema, {
				name: "paired",
				bindle: "web",
				assembly: AssemblyRule.SAME_COMMIT,
				subscriptions: [
					image,
					create(SubscriptionRecordSchema, {
						name: "decl",
						kind: SubscriptionKind.GIT_REPOSITORY,
						locator: "https://git.example.com/acme/web.git",
						branch: "main",
						includePaths: ["deploy"],
					}),
				],
			}),
			create(BuildSourceRecordSchema, {
				name: "ci",
				bindle: "web",
				subscriptions: [
					create(SubscriptionRecordSchema, {
						name: "wasm",
						kind: SubscriptionKind.HOBO_CI,
						locator: "web-build",
						artifactName: "dist/web.wasm",
						artifactKind: ArtifactKind.WASM_COMPONENT,
					}),
				],
			}),
			create(BuildSourceRecordSchema, {
				name: "rail-prod",
				bindle: "rail-prod",
				subscriptions: [
					create(SubscriptionRecordSchema, {
						name: "rail",
						kind: SubscriptionKind.HOBO_RAIL,
					}),
				],
			}),
			create(BuildSourceRecordSchema, {
				name: "npm",
				bindle: "web",
				subscriptions: [
					create(SubscriptionRecordSchema, {
						name: "pkg",
						kind: SubscriptionKind.PACKAGE_REGISTRY,
						ecosystem: "npm",
						locator: "@acme/web",
						semverRange: "^1.0.0",
					}),
				],
			}),
		];
		for (const record of records)
			expect(vets("#SourceBuildSource", parsedJson(record)), record.name).toBe(
				true,
			);
	});

	it("refuses what the parser refuses for structural reasons", () => {
		const good = parsedJson(
			create(BuildSourceRecordSchema, {
				name: "app",
				bindle: "web",
				subscriptions: [image],
			}),
		);
		if (!isRecord(good)) throw new Error("json");
		const base: Readonly<Record<string, JsonValue>> = good;
		const mutate = (patch: Readonly<Record<string, JsonValue>>): JsonValue => ({
			...base,
			...patch,
		});
		expect(vets("#SourceBuildSource", mutate({ name: "App!" }))).toBe(false);
		expect(vets("#SourceBuildSource", mutate({ subscriptions: [] }))).toBe(
			false,
		);
		expect(
			vets(
				"#SourceBuildSource",
				mutate({ assembly: "ASSEMBLY_RULE_SAME_COMMIT" }),
			),
		).toBe(false);
		const subscription = toJson(
			SubscriptionRecordSchema,
			create(SubscriptionRecordSchema, {
				...image,
				discoveryLimit: 20,
				selection: 1,
			}),
		);
		if (!isRecord(subscription)) throw new Error("json");
		const subscriptionBase: Readonly<Record<string, JsonValue>> = subscription;
		const withSub = (patch: Readonly<Record<string, JsonValue>>) =>
			mutate({ subscriptions: [{ ...subscriptionBase, ...patch }] });
		expect(vets("#SourceBuildSource", withSub({}))).toBe(true);
		expect(
			vets(
				"#SourceBuildSource",
				withSub({ locator: "https://user:pw@registry.example.com/x" }),
			),
		).toBe(false);
		expect(
			vets(
				"#SourceBuildSource",
				withSub({
					kind: "SUBSCRIPTION_KIND_HTTP_INDEX",
					artifactKind: "ARTIFACT_KIND_STATIC_ASSETS",
				}),
			),
		).toBe(false);
		expect(
			vets("#SourceBuildSource", withSub({ requireProvenance: false })),
		).toBe(false);
		expect(vets("#SourceBuildSource", withSub({ discoveryLimit: 500 }))).toBe(
			false,
		);
	});

	it("vets every journaled discovery record and its meta", async () => {
		const time = clock();
		const store = new MemoryEventStore();
		const fixture = new FixtureTransport(OCI_FIXTURES);
		const sources = createBuildSources({
			registrySources,
			store,
			tenant: TENANT,
			now: time.now,
			ledger: asLedger(new FakeLedger()),
			drivers: createSubscriptionDrivers({
				registrySources,
				http: fixture.http,
				credentials: new StaticCredentials({}),
			}),
			provenance: new FakeProvenance(),
			authorizer: new FakeAuthorizer(),
			webhookSecrets: new StaticCredentials({}),
		});
		const ctx = context(time.now);
		expect(
			(
				await sources.define(
					create(BuildSourceRecordSchema, {
						name: "app",
						bindle: "web",
						subscriptions: [image],
					}),
					ctx,
				)
			).ok,
		).toBe(true);
		expect((await sources.poll("app", ctx)).ok).toBe(true);
		const events = store
			.events(CD_STREAMS.source("app"))
			.filter((event) => event.type === CD_EVENTS.SourceArtifactDiscovered);
		expect(events.map((event) => event.meta?.outcome)).toEqual([
			"skipped",
			"skipped",
			"recorded",
		]);
		for (const event of events) {
			// SAFETY: the journal stores protobuf JSON written by the service.
			expect(vets("#SourceDiscoveredArtifact", event.data as JsonValue)).toBe(
				true,
			);
			expect(vets("#SourceDiscoveryMeta", event.meta ?? null)).toBe(true);
		}
		const defined = store
			.events(CD_STREAMS.source("app"))
			.find((event) => event.type === CD_EVENTS.SourceDefined);
		// SAFETY: the journal stores protobuf JSON written by the service.
		expect(vets("#SourceBuildSource", defined?.data as JsonValue)).toBe(true);
	});
});
