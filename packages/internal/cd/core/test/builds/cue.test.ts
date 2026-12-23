import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { create, type JsonValue, toJson } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	BuildOrigin,
	BuildRecordSchema,
	BuildSubject,
	TrustedPublisherRecordSchema,
} from "../../src/_generated/cd_pb.js";
import {
	createBuildLedger,
	parseBuildManifest,
	writeBuildManifest,
} from "../../src/builds/index.js";
import { parseTrustedPublisher } from "../../src/ingest/index.js";
import { manifest } from "./builders.js";
import {
	clock,
	context,
	MapArtifactVerifier,
	MemoryEventStore,
	RecordingTelemetry,
	TENANT,
} from "./fakes.js";

const here = dirname(fileURLToPath(import.meta.url));
const schema = resolve(here, "../../data-models/build.cue");

function findCue(): string | undefined {
	try {
		execFileSync("cue", ["version"], { stdio: "ignore" });
		return "cue";
	} catch {
		return undefined;
	}
}

const cue = findCue();
const scratch = mkdtempSync(join(tmpdir(), "hobo-cd-build-cue-"));
let written = 0;

function vets(definition: string, value: JsonValue): boolean {
	if (!cue) throw new Error("cue binary not found");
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

describe.skipIf(cue === undefined)(
	"build.cue agrees with the parse boundary (skips with no cue binary: run scripts/dev/bootstrap.sh)",
	() => {
		it("vets what writeBuildManifest emits and what the ledger records", async () => {
			const parsed = parseBuildManifest(manifest());
			if (!parsed.ok) throw new Error("fixture refused");
			expect(
				vets(
					"#Builds",
					JSON.parse(
						new TextDecoder().decode(writeBuildManifest(parsed.value)),
					),
				),
			).toBe(true);
			const artifacts = new MapArtifactVerifier();
			for (const item of parsed.value.artifacts)
				artifacts.register(item.coordinate, item.digest);
			const time = clock();
			const ledger = createBuildLedger({
				store: new MemoryEventStore(),
				tenant: TENANT,
				now: time.now,
				artifacts,
				telemetry: new RecordingTelemetry(),
			});
			const recorded = await ledger.record(
				{ manifest: parsed.value, origin: BuildOrigin.MANIFEST },
				context(time.now),
			);
			if (!recorded.ok) throw new Error("record refused");
			expect(
				vets("#BuildRecord", toJson(BuildRecordSchema, recorded.value)),
			).toBe(true);
		});

		it("refuses what the parser refuses", () => {
			const document = JSON.parse(
				new TextDecoder().decode(writeBuildManifest(manifest())),
			);
			const rail = Object.assign(Object.create(null), document, {
				subject: "BUILD_SUBJECT_RAIL",
			});
			const badDigest = Object.assign(Object.create(null), document, {
				declarationHash: "sha256:abc",
			});
			expect(
				parseBuildManifest(manifest({ subject: BuildSubject.RAIL })).ok,
			).toBe(false);
			expect(vets("#Builds", rail)).toBe(false);
			expect(vets("#Builds", badDigest)).toBe(false);
		});

		it("agrees on trusted publisher records", () => {
			const good = create(TrustedPublisherRecordSchema, {
				name: "github-shop",
				issuer: "https://token.actions.githubusercontent.com",
				audience: "https://cd.acme.example",
				requiredClaims: { repository: "acme/shop" },
				bindles: ["shop"],
			});
			const open = create(TrustedPublisherRecordSchema, {
				...good,
				requiredClaims: {},
			});
			expect(
				parseTrustedPublisher(good).ok &&
					vets(
						"#TrustedPublisherRecord",
						toJson(TrustedPublisherRecordSchema, good),
					),
			).toBe(true);
			expect(
				parseTrustedPublisher(open).ok ||
					vets(
						"#TrustedPublisherRecord",
						toJson(TrustedPublisherRecordSchema, open),
					),
			).toBe(false);
		});
	},
);
