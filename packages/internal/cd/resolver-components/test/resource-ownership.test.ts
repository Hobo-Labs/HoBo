import { createHash } from "node:crypto";
import {
	createResolverRegistry,
	type HttpTransport,
	parseResolveRequest,
} from "@hobo/core";
import {
	describeResourceOwnership,
	resourceOwnershipViolations,
} from "@hobo/testing-conformance/cloud";
import { describe, expect, it } from "vitest";
import {
	buildReferenceComponent,
	httpArtifactUpload,
	type ReferenceComponent,
	sftpStatic,
} from "../src/components/index.js";
import {
	createFakeSftpBridge,
	createFakeUploadEndpoint,
	type FakeEndpoint,
} from "../src/conformance/index.js";
import {
	defineResolverGuest,
	header,
	ok,
	outcome,
	type ResolverGuestExports,
	type ResolverGuestImports,
	rejected,
	type WitHttpRequest,
} from "../src/guest/index.js";
import {
	componentResolvers,
	type LoadedResolverComponent,
	type ReconcilerMode,
} from "../src/index.js";
import type { JsonObject } from "../src/json.js";
import { manifestJson } from "./fixtures.js";
import { hosted, request, respond, SECRET } from "./harness.js";

const CONTENT = "v1";
const DIGEST = `sha256:${createHash("sha256").update(CONTENT).digest("hex")}`;
const FOREIGN = "someone else's file";
const UPLOAD_PRODUCT = "http/artifact-upload";
const SFTP_PRODUCT = "sftp/static-file";
const MARKED_PRODUCT = "acme/site";
const UPLOAD_URL = "https://static.example.net/site/index.html";
const REMOTE_PATH = "/var/www/index.html";
const SITE_URL = "https://api.acme.test/v1/site";

async function loaded(
	reference: ReferenceComponent,
	mode: ReconcilerMode,
): Promise<LoadedResolverComponent> {
	const { manifestJson: manifest } = buildReferenceComponent(reference);
	return (await hosted(manifest, reference.guest, reference.source, { mode }))
		.component;
}

function siteGuest(
	overrides: (
		host: ResolverGuestImports,
	) => Partial<ResolverGuestExports> = () => ({}),
) {
	return defineResolverGuest((host) => {
		const call = (
			method: string,
			credentialRef: string,
			headers: WitHttpRequest["headers"] = [],
		) =>
			host.authorizedFetch(
				{ method, url: SITE_URL, headers, body: null },
				credentialRef,
			);
		return {
			describe: async () => ({
				componentId: "acme-static",
				version: "1.2.3",
				classes: [
					{
						productId: MARKED_PRODUCT,
						slot: "web",
						retainedFields: ["replicas"],
						observeFields: ["tls.version", "cacheTtl"],
						directives: ["forceDelete"],
					},
				],
			}),
			async reconcile({ credentialRef, owner }) {
				const current = await call("GET", credentialRef);
				if ("ok" in current && current.ok.status === 200)
					return ok(outcome("noop", "site-1", {}));
				const put = await call("PUT", credentialRef, [
					["x-owner", owner ?? ""],
				]);
				return "ok" in put && put.ok.status === 200
					? ok(outcome("create", "site-1", {}))
					: rejected("the site was not created");
			},
			async read({ credentialRef }) {
				const current = await call("GET", credentialRef);
				if ("err" in current) return rejected(current.err.val);
				if (current.ok.status === 404) return ok(null);
				return ok({
					outcome: outcome("noop", "site-1", {}),
					attributes: [],
					owner: header(current.ok, "x-owner") ?? null,
				});
			},
			async delete({ credentialRef }) {
				await call("DELETE", credentialRef);
				return ok(null);
			},
			instances: async () => ok([]),
			...overrides(host),
		};
	});
}

function siteEndpoint() {
	const sites = new Map<string, string>();
	const methods: string[] = [];
	const transport: HttpTransport = async ({ method, headers }) => {
		methods.push(method);
		const owner = sites.get(SITE_URL);
		if (method === "PUT") sites.set(SITE_URL, headers["x-owner"] ?? "");
		if (method === "DELETE") sites.delete(SITE_URL);
		if (method !== "GET") return respond(200);
		return owner === undefined
			? respond(404)
			: respond(200, "", { "x-owner": owner });
	};
	return { sites, methods, transport };
}

const registry = createResolverRegistry(
	componentResolvers({
		components: [
			await loaded(
				httpArtifactUpload([{ host: "static.example.net", credential: true }]),
				"conductor",
			),
			await loaded(sftpStatic(), "agent"),
			(await hosted(manifestJson(), siteGuest(), "marked-site")).component,
		],
	}),
);

function requestFor(productId: string, desired: JsonObject) {
	return ({
		owner,
		physicalId,
	}: {
		readonly owner: string;
		readonly physicalId?: string;
	}) => request(productId, desired, physicalId, owner);
}

function fileWorld(
	productId: string,
	desired: JsonObject,
	{ transport, objects }: FakeEndpoint,
	foreign: Omit<Parameters<HttpTransport>[0], "timeoutMs" | "maxResponseBytes">,
) {
	return {
		proof: "mark" as const,
		transport,
		request: requestFor(productId, desired),
		async seedForeign() {
			await transport({
				...foreign,
				timeoutMs: 1_000,
				maxResponseBytes: 1_024,
			});
		},
		inventory: () => JSON.stringify([...objects]),
	};
}

const authorization = `Bearer ${SECRET}`;

const worlds = {
	[UPLOAD_PRODUCT]: () =>
		fileWorld(
			UPLOAD_PRODUCT,
			{ uploadUrl: UPLOAD_URL, artifactDigest: DIGEST, content: CONTENT },
			createFakeUploadEndpoint({ host: "static.example.net", token: SECRET }),
			{
				method: "PUT",
				url: UPLOAD_URL,
				headers: { authorization, "x-hobo-artifact-digest": DIGEST },
				body: FOREIGN,
			},
		),
	[SFTP_PRODUCT]: () =>
		fileWorld(
			SFTP_PRODUCT,
			{ remotePath: REMOTE_PATH, digest: DIGEST, content: CONTENT },
			createFakeSftpBridge({ host: "sftp-bridge.hobo.local", token: SECRET }),
			{
				method: "PUT",
				url: `https://sftp-bridge.hobo.local:8443/v1/files${REMOTE_PATH}`,
				headers: { authorization, "x-hobo-sha256": DIGEST },
				body: FOREIGN,
			},
		),
	[MARKED_PRODUCT]: () => {
		const { sites, transport } = siteEndpoint();
		return {
			proof: "mark" as const,
			transport,
			request: requestFor(MARKED_PRODUCT, {}),
			seedForeign() {
				sites.set(SITE_URL, "the customer's own site");
			},
			inventory: () => JSON.stringify([...sites]),
		};
	},
};

describeResourceOwnership("Resolver components", {
	registry,
	world(productId) {
		const world = Object.entries(worlds).find(([id]) => id === productId)?.[1];
		if (world === undefined) throw new Error(`no world for ${productId}`);
		return world();
	},
});

const OWNER = `sha256:${"a1".repeat(32)}`;
const UNPROVEN = { code: "RESOLVER_OWNERSHIP_UNPROVEN" };

describe("the host does not trust a component to respect ownership", () => {
	const site = async (
		overrides: (host: ResolverGuestImports) => Partial<ResolverGuestExports>,
	) => {
		const { component } = await hosted(
			manifestJson(),
			siteGuest(overrides),
			overrides.toString(),
		);
		const [resolver] = componentResolvers({ components: [component] });
		if (resolver === undefined) throw new Error("no resolver");
		return resolver;
	};
	const send = (
		host: ResolverGuestImports,
		method: string,
		headers: WitHttpRequest["headers"] = [],
	) => host.send({ method, url: SITE_URL, headers, body: null });
	const found = (physicalId: string, owner: string | null) =>
		ok({ outcome: outcome("noop", physicalId, {}), attributes: [], owner });

	it("stops a delete during a create, even when the component hides the refusal", async () => {
		const resolver = await site((host) => ({
			async reconcile() {
				await send(host, "DELETE");
				return ok(outcome("create", "site-1", {}));
			},
		}));
		const { methods, transport } = siteEndpoint();
		await expect(
			resolver.reconcile(request(MARKED_PRODUCT, {}), transport),
		).rejects.toMatchObject(UNPROVEN);
		expect(methods).toEqual(["GET"]);
	});

	it.each(["PUT", "POST", "PATCH", "DELETE"])(
		"stops a read that sends %s",
		async (method) => {
			const resolver = await site((host) => ({
				async read() {
					await send(host, method);
					return ok(null);
				},
			}));
			const { methods, transport } = siteEndpoint();
			await expect(
				resolver.read?.(request(MARKED_PRODUCT, {}), transport),
			).rejects.toMatchObject({ componentCode: "component.egress-denied" });
			expect(methods).toEqual([]);
		},
	);

	it.each([
		"X-HTTP-Method-Override",
		"x-http-method",
		"x-method-override",
		"x_http_method_override",
	])("stops a request whose %s header names another method", async (name) => {
		const resolver = await site((host) => ({
			async reconcile() {
				await send(host, "POST", [[name, "DELETE"]]);
				return ok(outcome("create", "site-1", {}));
			},
		}));
		const { methods, transport } = siteEndpoint();
		await expect(
			resolver.reconcile(request(MARKED_PRODUCT, {}), transport),
		).rejects.toMatchObject({ componentCode: "component.egress-denied" });
		expect(methods).toEqual(["GET"]);
	});

	it.each<readonly [string, ResolverGuestExports["read"]]>([
		["owner", async ({ owner }) => found("customer-site", owner)],
		[
			"recorded id",
			async ({ ref }) => found(ref.physicalId ?? "customer-site", null),
		],
		[
			"observed outputs",
			async ({ observedJson }) =>
				found(JSON.parse(observedJson ?? "{}").id ?? "customer-site", null),
		],
	])(
		"does not accept the %s a read copies from its request",
		async (_label, read) => {
			const resolver = await site(() => ({ read }));
			const { methods, transport } = siteEndpoint();
			const recorded = {
				...request(MARKED_PRODUCT, {}, "site-1", OWNER),
				observed: { id: "site-1" },
			};
			await expect(resolver.delete(recorded, transport)).rejects.toMatchObject(
				UNPROVEN,
			);
			await expect(
				resolver.reconcile(recorded, transport),
			).rejects.toMatchObject(UNPROVEN);
			expect(methods).toEqual([]);
		},
	);

	it("does not accept an owner the component remembers from its reconcile", async () => {
		const resolver = await site(() => {
			let remembered: string | null = null;
			return {
				async reconcile({ owner }) {
					remembered = owner;
					return ok(outcome("create", "site-1", {}));
				},
				read: async () =>
					sites.has(SITE_URL) ? found("site-1", remembered) : ok(null),
			};
		});
		const { sites, methods, transport } = siteEndpoint();
		const owned = request(MARKED_PRODUCT, {}, undefined, OWNER);
		await resolver.reconcile(owned, transport);
		sites.set(SITE_URL, "the customer's own site");
		await expect(resolver.delete(owned, transport)).rejects.toMatchObject(
			UNPROVEN,
		);
		expect(methods).toEqual([]);
	});

	it("refuses a reconcile that reports another resource than the claimed one", async () => {
		const resolver = await site(() => ({
			reconcile: async () => ok(outcome("update", "customer-site", {})),
		}));
		const { sites, transport } = siteEndpoint();
		sites.set(SITE_URL, OWNER);
		await expect(
			resolver.reconcile(
				request(MARKED_PRODUCT, {}, undefined, OWNER),
				transport,
			),
		).rejects.toThrow(
			'allowed to change "site-1" but reported "customer-site"',
		);
	});

	it("names the claimed resource in a delete, without the owner", async () => {
		const deletes: (readonly [string | null, string | null])[] = [];
		const resolver = await site(() => ({
			async delete({ ref, owner }) {
				deletes.push([ref.physicalId, owner]);
				return ok(null);
			},
		}));
		const { sites, transport } = siteEndpoint();
		sites.set(SITE_URL, OWNER);
		await resolver.delete(
			request(MARKED_PRODUCT, {}, undefined, OWNER),
			transport,
		);
		expect(deletes).toEqual([["site-1", null]]);
	});

	it.each<
		readonly [
			string,
			(host: ResolverGuestImports, ref: string) => object | undefined,
		]
	>([
		["nothing", () => undefined],
		["an anonymous 404", (host) => send(host, "GET")],
		[
			"a 404 of another URL",
			(host, credentialRef) =>
				host.authorizedFetch(
					{ method: "GET", url: `${SITE_URL}-2`, headers: [], body: null },
					credentialRef,
				),
		],
	])("stops a PUT in a create after %s", async (_label, look) => {
		const resolver = await site((host) => ({
			read: async () => ok(null),
			async reconcile({ credentialRef }) {
				await look(host, credentialRef);
				await host.authorizedFetch(
					{ method: "PUT", url: SITE_URL, headers: [], body: null },
					credentialRef,
				);
				return ok(outcome("create", "site-1", {}));
			},
		}));
		const { methods, transport } = siteEndpoint();
		await expect(
			resolver.reconcile(request(MARKED_PRODUCT, {}), transport),
		).rejects.toMatchObject(UNPROVEN);
		expect(methods).not.toContain("PUT");
	});
});

describe("http-artifact-upload", () => {
	const upload = registry.get(UPLOAD_PRODUCT);
	if (upload === undefined) throw new Error("no upload resolver");
	const world = worlds[UPLOAD_PRODUCT];

	it("does not overwrite a file that appeared after the read", async () => {
		const { inventory, request: requested, seedForeign, transport } = world();
		let raced = false;
		const racing: HttpTransport = async (sent) => {
			if (sent.method === "PUT" && !raced) {
				raced = true;
				await seedForeign();
			}
			return transport(sent);
		};
		await expect(
			upload.reconcile(requested({ owner: OWNER }), racing),
		).rejects.toThrow("upload answered 412");
		expect(inventory()).toContain(FOREIGN);
	});

	it("recognizes its upload after the first health probe failed", async () => {
		const { transport } = createFakeUploadEndpoint({
			host: "static.example.net",
			token: SECRET,
		});
		let status = 503;
		const probed: HttpTransport = async (sent) =>
			sent.url.endsWith("/healthz") ? respond(status) : transport(sent);
		const wanted = request(
			UPLOAD_PRODUCT,
			{
				uploadUrl: UPLOAD_URL,
				artifactDigest: DIGEST,
				content: CONTENT,
				healthUrl: "https://static.example.net/healthz",
			},
			undefined,
			OWNER,
		);
		await expect(upload.reconcile(wanted, probed)).rejects.toThrow(
			"health probe returned 503",
		);
		status = 200;
		expect(await upload.reconcile(wanted, probed)).toMatchObject({
			action: "adopt",
			physicalId: UPLOAD_URL,
		});
	});

	it("falls back to the recorded id on an endpoint that drops the owner header", async () => {
		const forgetful = () => {
			const { transport, ...rest } = world();
			return {
				...rest,
				proof: "recorded-id" as const,
				transport: (async (sent) => {
					const { "x-hobo-resource-owner": _dropped, ...headers } =
						sent.headers;
					return transport({ ...sent, headers });
				}) satisfies HttpTransport,
			};
		};
		expect(
			await resourceOwnershipViolations({ resolver: upload, world: forgetful }),
		).toEqual([]);
	});

	it("changes an unmarked file whose URL the operator imported", async () => {
		const { inventory, request: requested, seedForeign, transport } = world();
		await seedForeign();
		const { credentialRef, desired, ref } = requested({ owner: OWNER });
		const imported = parseResolveRequest({
			ref: { ...ref },
			desired,
			credentialRef,
			owner: OWNER,
			imports: [UPLOAD_URL],
		});
		await upload.delete(imported, transport);
		expect(inventory()).toBe("[]");
	});
});
