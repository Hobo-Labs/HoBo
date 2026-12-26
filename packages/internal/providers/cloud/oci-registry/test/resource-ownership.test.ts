import {
	guardMutations,
	parseResolveRequest,
	type ResolveOutcome,
	type ResolveRequest,
	ResolverError,
} from "@hobo/core";
import { describeResourceOwnership } from "@hobo/testing-conformance/cloud";
import { describe, expect, it } from "vitest";
import {
	OCI_REGISTRY_IMAGE_PRODUCT_ID,
	type OciRegistryResolverOptions,
	ociRegistryResolverRegistry,
} from "../src/index.js";
import type { FakeHostConfig } from "../src/testing/fake-registry.js";
import { FakeRegistryWorld, image } from "../src/testing.js";

const HOST = "registry.target.test";
const REPOSITORY = "team/app";
const OWNER = `sha256:${"a1".repeat(32)}`;
const customer = image({ platform: "customer", binary: false });
const first = image({ platform: "first", binary: false });
const second = image({ platform: "second", binary: false });

const tagNamed = (tag: string) => `${HOST}/${REPOSITORY}:${tag}`;
const recordedAt = (digest: string) => `${HOST}/${REPOSITORY}@${digest}`;

function registry(options: Partial<OciRegistryResolverOptions> = {}) {
	const stored = new Map(
		[first, second].flatMap((entry) => [
			[entry.digest, Buffer.from(entry.text, "utf8")] as const,
			...entry.blobs.map((blob) => [blob.digest, blob.bytes] as const),
		]),
	);
	return ociRegistryResolverRegistry({
		registry: { host: HOST },
		resolveCredential: async () => ({ kind: "anonymous" }),
		artifactStore: { get: async (digest) => stored.get(digest) },
		allowManifestDelete: true,
		...options,
	});
}

function resolverOf(options: Partial<OciRegistryResolverOptions> = {}) {
	const resolver = registry(options).get(OCI_REGISTRY_IMAGE_PRODUCT_ID);
	if (!resolver) throw new Error("oci-registry.image/v1 is not registered");
	return resolver;
}

function request(
	identity: {
		readonly owner?: string;
		readonly physicalId?: string | undefined;
		readonly imports?: readonly string[];
	},
	digest = first.digest,
	tags: readonly string[] = ["latest", "stable"],
): ResolveRequest {
	const { owner, physicalId, imports } = identity;
	return parseResolveRequest({
		ref: {
			slot: "service",
			productId: OCI_REGISTRY_IMAGE_PRODUCT_ID,
			logicalId: "app-image",
			...(physicalId === undefined ? undefined : { physicalId }),
		},
		desired: {
			registry: HOST,
			repository: REPOSITORY,
			digest,
			tags: [...tags],
		},
		credentialRef: "vault://oci/target",
		...(owner === undefined ? undefined : { owner }),
		...(imports === undefined ? undefined : { imports: [...imports] }),
	});
}

function registryWorld(tagList: FakeHostConfig["tagList"] = {}) {
	const world = new FakeRegistryWorld("utf-8", [{ host: HOST, tagList }]);
	const repo = world.repo(HOST, REPOSITORY);
	return {
		repo,
		world,
		transport: guardMutations(world.transport, OCI_REGISTRY_IMAGE_PRODUCT_ID),
		seedForeign(tag = "stable") {
			for (const blob of customer.blobs)
				world.seedBlob(HOST, REPOSITORY, blob.bytes);
			world.seedManifest(HOST, REPOSITORY, customer.text, customer.mediaType, [
				tag,
			]);
		},
		inventory: () =>
			JSON.stringify([[...repo.manifests.keys()], [...repo.tags]]),
	};
}

function recordOf(outcome: ResolveOutcome | undefined): string | undefined {
	return outcome?.unproven === true ? undefined : outcome?.physicalId;
}

async function refusalCode(run: Promise<unknown>): Promise<string> {
	try {
		await run;
		return "no refusal";
	} catch (error) {
		return error instanceof ResolverError ? error.code : String(error);
	}
}

describeResourceOwnership("OCI registry", {
	registry: registry(),
	world: () => {
		const { world, seedForeign, inventory } = registryWorld();
		return {
			proof: "content",
			transport: world.transport,
			request: (identity) => request(identity),
			seedForeign: () => seedForeign(),
			inventory,
		};
	},
});

describe("OCI registry tags", () => {
	it.each([
		[tagNamed("stable"), first.digest],
		[tagNamed("latest"), customer.digest],
		["stable", customer.digest],
		[`${HOST}/${REPOSITORY}`, customer.digest],
	])("with %s imported, an unrecorded tag ends at %s", async (name, digest) => {
		const { repo, transport, seedForeign } = registryWorld();
		seedForeign();
		const code = await refusalCode(
			resolverOf({ allowManifestDelete: false }).reconcile(
				request({ owner: OWNER, imports: [name] }),
				transport,
			),
		);
		expect(code).toBe(
			digest === first.digest ? "no refusal" : "RESOLVER_OWNERSHIP_UNPROVEN",
		);
		expect(repo.tags.get("stable")).toBe(digest);
	});

	it("names in the refusal exactly what to import", async () => {
		const { transport, seedForeign } = registryWorld();
		seedForeign();
		await expect(
			resolverOf().reconcile(request({ owner: OWNER }), transport),
		).rejects.toThrow(`add "${tagNamed("stable")}" to the names`);
	});

	it("moves every tag from the recorded content to the promoted content, also after an interrupted move", async () => {
		const { repo, transport } = registryWorld();
		const resolver = resolverOf({ allowManifestDelete: false });
		const { physicalId } = await resolver.reconcile(
			request({ owner: OWNER }),
			transport,
		);
		const promoted = request({ owner: OWNER, physicalId }, second.digest);
		await resolver.reconcile(promoted, transport);
		repo.tags.set("stable", first.digest);
		const resumed = await resolver.reconcile(promoted, transport);
		expect(resumed.physicalId).toBe(recordedAt(second.digest));
		expect([...repo.tags.values()]).toEqual([second.digest, second.digest]);
	});

	it("refuses to take back a tag someone moved off the recorded content, and leaves it on delete", async () => {
		const { repo, transport, seedForeign } = registryWorld();
		const resolver = resolverOf();
		const { physicalId } = await resolver.reconcile(
			request({ owner: OWNER }),
			transport,
		);
		seedForeign();
		const recorded = request({ owner: OWNER, physicalId });
		expect(await refusalCode(resolver.reconcile(recorded, transport))).toBe(
			"RESOLVER_OWNERSHIP_UNPROVEN",
		);
		await resolver.delete(recorded, transport);
		expect([...repo.tags]).toEqual([["stable", customer.digest]]);
	});

	it("shares content between deployments but refuses to adopt content it may later delete", async () => {
		const { repo, transport } = registryWorld();
		await resolverOf().reconcile(
			request({ owner: OWNER }, first.digest, ["candidate"]),
			transport,
		);
		const stable = request(
			{ owner: `sha256:${"b2".repeat(32)}` },
			first.digest,
			["stable"],
		);
		expect(await refusalCode(resolverOf().reconcile(stable, transport))).toBe(
			"RESOLVER_OWNERSHIP_UNPROVEN",
		);
		await resolverOf({ allowManifestDelete: false }).reconcile(
			stable,
			transport,
		);
		expect([...repo.tags.keys()]).toEqual(["candidate", "stable"]);
	});

	it("refuses to read a foreign tag for an owner and observes it for nobody", async () => {
		const { transport, seedForeign } = registryWorld();
		seedForeign();
		const read = (identity: { owner?: string }) =>
			Promise.resolve(resolverOf().read?.(request(identity), transport));
		expect(await refusalCode(read({ owner: OWNER }))).toBe(
			"RESOLVER_OWNERSHIP_UNPROVEN",
		);
		expect(await read({})).toBeUndefined();
	});

	it("finishes a first publish that stopped before its record", async () => {
		const { repo, transport } = registryWorld();
		const resolver = resolverOf({ allowManifestDelete: false });
		await resolver.reconcile(request({ owner: OWNER }), transport);
		repo.tags.delete("stable");
		const resumed = await resolver.reconcile(
			request({ owner: OWNER }),
			transport,
		);
		expect(resumed.outputs.ready).toBe(true);
		expect(resumed).toMatchObject({ action: "adopt", unproven: true });
		expect([...repo.tags.values()]).toEqual([first.digest, first.digest]);
	});

	it.each(["reconcile", "read"] as const)(
		"deletes nothing after a %s that only found the same content",
		async (operation) => {
			const { transport, inventory } = registryWorld();
			const resolver = resolverOf({ allowManifestDelete: false });
			const other = `sha256:${"b2".repeat(32)}`;
			await resolver.reconcile(request({ owner: other }), transport);
			const before = inventory();
			const found = await resolver[operation]?.(
				request({ owner: OWNER }),
				transport,
			);
			expect(found).toMatchObject({ action: "adopt", unproven: true });
			const recorded = { owner: OWNER, physicalId: recordOf(found) };
			expect(
				await refusalCode(resolver.delete(request(recorded), transport)),
			).toBe("RESOLVER_OWNERSHIP_UNPROVEN");
			expect(inventory()).toBe(before);
		},
	);

	it("records content that every declared tag was imported for", async () => {
		const { transport } = registryWorld();
		const resolver = resolverOf({ allowManifestDelete: false });
		await resolver.reconcile(request({ owner: OWNER }), transport);
		const imported = await resolver.reconcile(
			request({
				owner: OWNER,
				imports: [tagNamed("latest"), tagNamed("stable")],
			}),
			transport,
		);
		expect(imported.action).toBe("adopt");
		expect(recordOf(imported)).toBe(recordedAt(first.digest));
	});

	it("rolls back to content that still exists and stays able to move on and delete", async () => {
		const { repo, transport } = registryWorld();
		let physicalId: string | undefined;
		const actions: string[] = [];
		for (const digest of [
			first.digest,
			second.digest,
			first.digest,
			second.digest,
		]) {
			const outcome = await resolverOf().reconcile(
				request({ owner: OWNER, physicalId }, digest),
				transport,
			);
			actions.push(outcome.action);
			physicalId = recordOf(outcome);
			expect(physicalId).toBe(recordedAt(digest));
		}
		expect(actions).toEqual(["create", "create", "update", "update"]);
		await resolverOf().delete(
			request({ owner: OWNER, physicalId }, second.digest),
			transport,
		);
		expect([...repo.tags]).toEqual([]);
		expect([...repo.manifests.keys()]).toEqual([first.digest]);
	});
});

describe("OCI registry deletes", () => {
	async function published(tagList?: FakeHostConfig["tagList"]) {
		const opened = registryWorld(tagList);
		const { physicalId } = await resolverOf().reconcile(
			request({ owner: OWNER }),
			opened.transport,
		);
		return { ...opened, physicalId };
	}

	it("keeps a manifest that a customer's tag names, wherever the tag list shows it", async () => {
		for (const tagList of [
			{},
			{ pageSize: 1 },
			{
				pageSize: 1,
				link: `<https://${HOST}/v2/${REPOSITORY}/tags/list?last=stable>; rel="next"`,
			},
		]) {
			const { repo, transport, inventory, physicalId } =
				await published(tagList);
			repo.tags.set("zz-customer", first.digest);
			const before = inventory();
			const recorded = { owner: OWNER, physicalId };
			await expect(
				resolverOf().delete(request(recorded), transport),
			).rejects.toMatchObject({
				code: "RESOLVER_OWNERSHIP_UNPROVEN",
				message: expect.stringContaining(tagNamed("zz-customer")),
			});
			expect(inventory()).toBe(before);
			await resolverOf().delete(
				request({ ...recorded, imports: [tagNamed("zz-customer")] }),
				transport,
			);
			expect(repo.manifests.size).toBe(0);
		}
	});

	it("continues a full page that carries no Link header", async () => {
		const { repo, transport, inventory, physicalId } = await published({
			link: false,
		});
		seedTags(repo.tags, 100, second.digest);
		repo.tags.set("zz-customer", first.digest);
		const before = inventory();
		expect(
			await refusalCode(
				resolverOf().delete(request({ owner: OWNER, physicalId }), transport),
			),
		).toBe("RESOLVER_OWNERSHIP_UNPROVEN");
		expect(inventory()).toBe(before);
	});

	it.each([
		["does not serve it", { status: 404 }],
		["forbids it", { status: 403 }],
		[
			"continues it on another host",
			{
				pageSize: 1,
				link: `<https://elsewhere.test/v2/${REPOSITORY}/tags/list?last=latest>; rel="next"`,
			},
		],
		["continues it with an unreadable Link", { pageSize: 1, link: "page two" }],
		[
			"never ends it",
			{
				pageSize: 1,
				link: `</v2/${REPOSITORY}/tags/list?n=1>; rel="next"`,
			},
		],
	])(
		"deletes nothing when the tag list is incomplete because the registry %s",
		async (_, tagList) => {
			const { transport, inventory, physicalId } = await published(tagList);
			const before = inventory();
			expect(
				await refusalCode(
					resolverOf().delete(request({ owner: OWNER, physicalId }), transport),
				),
			).not.toBe("no refusal");
			expect(inventory()).toBe(before);
		},
	);

	it("deletes no tag when a later declared tag is not proven", async () => {
		const { repo, transport, seedForeign, inventory } = registryWorld();
		seedForeign("stable");
		repo.tags.set("latest", first.digest);
		for (const blob of first.blobs) repo.blobs.add(blob.digest);
		repo.manifests.set(first.digest, {
			text: first.text,
			mediaType: first.mediaType,
		});
		const before = inventory();
		expect(
			await refusalCode(
				resolverOf().delete(
					request({ owner: OWNER, imports: [tagNamed("latest")] }),
					transport,
				),
			),
		).toBe("RESOLVER_OWNERSHIP_UNPROVEN");
		expect(inventory()).toBe(before);
	});

	it("removes the tags of an interrupted move, at the recorded and at the desired digest", async () => {
		const { repo, transport } = registryWorld();
		const resolver = resolverOf({ allowManifestDelete: false });
		const { physicalId } = await resolver.reconcile(
			request({ owner: OWNER }),
			transport,
		);
		const moving = request({ owner: OWNER, physicalId }, second.digest);
		await resolver.reconcile(moving, transport);
		repo.tags.set("stable", first.digest);
		await resolver.delete(moving, transport);
		expect([...repo.tags]).toEqual([]);
	});
});

function seedTags(tags: Map<string, string>, count: number, digest: string) {
	for (let index = 0; index < count; index++)
		tags.set(`m-${String(index).padStart(3, "0")}`, digest);
}
