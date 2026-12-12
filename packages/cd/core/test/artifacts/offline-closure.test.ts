import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	ArtifactKind,
	FreightOrigin,
	RetentionPolicyRecordSchema,
} from "../../src/_generated/cd_pb.js";
import {
	createArtifactStore,
	createArtifactVerifier,
	lookupOfflinePackageSubject,
	type OfflinePackageKind,
	readOfflinePackageClosure,
	sha256Digest,
} from "../../src/artifacts/index.js";
import { createFreightLedger } from "../../src/freight/index.js";
import { manifest } from "../freight/builders.js";
import {
	clock,
	context,
	FakeAuthorizer,
	fid,
	MemoryEventStore,
	TENANT,
} from "../freight/fakes.js";
import { bytesOf, ScriptedTransport } from "./fakes.js";

const kinds: readonly OfflinePackageKind[] = [
	"npm",
	"wit",
	"wasm",
	"oci",
	"bundle",
];

async function harness() {
	const store = new MemoryEventStore();
	const time = clock();
	const ctx = context(time.now);
	const base = { store, tenant: TENANT, now: time.now };
	const artifacts = createArtifactStore({ backend: "memory" }, base);
	const network = new ScriptedTransport();
	const verifier = createArtifactVerifier({
		...base,
		artifacts,
		http: network.http,
	});
	const freight = createFreightLedger({
		...base,
		artifacts: verifier,
		authorizer: new FakeAuthorizer(),
	});
	const refs = await Promise.all(
		kinds.map((kind) =>
			artifacts.put(
				bytesOf(kind),
				{
					name: kind,
					kind: ArtifactKind.PACKAGE,
					mediaType: "application/octet-stream",
				},
				ctx,
			),
		),
	);
	const [root, ...dependencies] = refs.map((artifact) => artifact.digest);
	if (root === undefined) throw new Error("missing root");
	async function record(labels: Record<string, string> = {}) {
		const result = await freight.record(
			{
				manifest: manifest({
					artifacts: refs,
					provenance: [],
					labels,
					declarationHash: sha256Digest(
						bytesOf(
							Object.keys(labels).length > 0 ? "replacement" : "original",
						),
					),
				}),
				origin: FreightOrigin.MANIFEST,
			},
			ctx,
		);
		if (!result.ok) throw new Error(JSON.stringify(result.reasons));
		return result.value.freightId;
	}
	const freightId = await record();
	const request = {
		freightId,
		roots: [root],
		subjects: refs.map((artifact, index) => ({
			digest: artifact.digest,
			kind: kinds[index] ?? "bundle",
			dependencies: index === 0 ? dependencies : [root],
		})),
	};
	return {
		request,
		read: () =>
			readOfflinePackageClosure({ store, freight, artifacts }, request),
		record,
		freight,
		artifacts,
		network,
		ctx,
		time,
	};
}

describe("offline package closure", () => {
	it("reads a complete cyclic graph from the local digest store across package classes", async () => {
		const h = await harness();
		const before = await h.read();
		expect(before.ready).toBe(true);
		expect(before.entries.map((entry) => entry.kind).sort()).toEqual(
			[...kinds].sort(),
		);
		h.request.subjects.reverse();
		expect(await h.read()).toEqual(before);
		expect(h.network.requests).toEqual([]);
	});

	it("retains the closure identity after bytes disappear and reports missing dependency descriptions", async () => {
		const h = await harness();
		const before = await h.read();
		const [first] = before.entries;
		if (first === undefined) throw new Error("missing stored artifact");
		await h.artifacts.delete(first.digest, "fixture expiry", h.ctx);
		const offline = await h.read();
		expect(offline.ready).toBe(false);
		expect(offline.closureDigest).toBe(before.closureDigest);
		expect(lookupOfflinePackageSubject(offline, first.digest)?.state).toBe(
			"unavailable",
		);
		const unknown = sha256Digest(bytesOf("missing child"));
		h.request.subjects
			.find((subject) => subject.digest === h.request.roots[0])
			?.dependencies.push(unknown);
		expect(lookupOfflinePackageSubject(await h.read(), unknown)?.state).toBe(
			"missing-description",
		);
	});

	it("invalidates available bytes when Freight is explicitly replaced, expired, or withdrawn", async () => {
		const replaced = await harness();
		await replaced.record({
			"hobo.cd/replaces-freight": replaced.request.freightId,
		});
		expect(
			(await replaced.read()).entries.every(
				(entry) => entry.state === "replaced",
			),
		).toBe(true);

		const expired = await harness();
		expired.time.advance(60_000);
		await expired.freight.retire(
			create(RetentionPolicyRecordSchema, {
				bindle: "shop",
				keepUnpromotedMs: 1n,
			}),
			expired.ctx,
		);
		expect(
			(await expired.read()).entries.every(
				(entry) => entry.state === "expired",
			),
		).toBe(true);

		const withdrawn = await harness();
		const result = await withdrawn.freight.yank(
			fid(withdrawn.request.freightId),
			"fixture yank",
			withdrawn.ctx,
		);
		expect(result.ok).toBe(true);
		expect(
			(await withdrawn.read()).entries.every(
				(entry) => entry.state === "withdrawn",
			),
		).toBe(true);
	});
});
