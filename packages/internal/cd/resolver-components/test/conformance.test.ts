// The reference components pass the conformance kit; a component that
// breaks the contract fails the named check.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	buildReferenceComponent,
	httpArtifactUpload,
	sftpStatic,
} from "../src/components/index.js";
import {
	CONFORMANCE_CHECKS,
	createFakeSftpBridge,
	createFakeUploadEndpoint,
	failedChecks,
	runResolverComponentConformance,
} from "../src/conformance/index.js";
import {
	defineResolverGuest,
	ok,
	outcome,
	type ResolverGuestExports,
	type ResolverGuestImports,
	type WitResolveRequest,
} from "../src/guest/index.js";
import type { LoadedResolverComponent } from "../src/index.js";
import type { JsonObject } from "../src/json.js";
import { componentResolvers, isComponentResolver } from "../src/resolver.js";
import { manifestJson } from "./fixtures.js";
import { CREDENTIAL_REF, hosted, SECRET } from "./harness.js";

const OWNERS = {
	owner: `sha256:${"a1".repeat(32)}`,
	otherOwner: `sha256:${"b2".repeat(32)}`,
};

const sha = (text: string) =>
	`sha256:${createHash("sha256").update(text).digest("hex")}`;

describe("conformance kit: reference components", () => {
	it("http-artifact-upload passes every check", async () => {
		const reference = httpArtifactUpload([
			{ host: "static.example.net", credential: true },
		]);
		const built = buildReferenceComponent(reference);
		const { component } = await hosted(
			built.manifestJson,
			reference.guest,
			reference.source,
		);
		const endpoint = createFakeUploadEndpoint({
			host: "static.example.net",
			token: SECRET,
		});
		const report = await runResolverComponentConformance({
			component,
			productId: "http/artifact-upload",
			upstream: endpoint.transport,
			desired: {
				uploadUrl: "https://static.example.net/site/index.html",
				artifactDigest: sha("<h1>v1</h1>"),
				content: "<h1>v1</h1>",
				contentType: "text/html",
				healthUrl: "https://static.example.net/healthz",
			},
			changed: {
				uploadUrl: "https://static.example.net/site/index.html",
				artifactDigest: sha("<h1>v2</h1>"),
				content: "<h1>v2</h1>",
				contentType: "text/html",
				healthUrl: "https://static.example.net/healthz",
			},
			...OWNERS,
			credentialRef: CREDENTIAL_REF,
			credentialMaterial: [`Bearer ${SECRET}`],
		});
		expect(failedChecks(report)).toEqual([]);
		expect(report.passed).toBe(true);
		expect(report.checks.map((check) => check.id)).toEqual([
			...CONFORMANCE_CHECKS,
		]);
	});

	it("sftp-static passes every check through the agent-local bridge", async () => {
		const reference = sftpStatic();
		const built = buildReferenceComponent(reference);
		const { component } = await hosted(
			built.manifestJson,
			reference.guest,
			reference.source,
			{ mode: "agent" },
		);
		const bridge = createFakeSftpBridge({
			host: "sftp-bridge.hobo.local",
			token: SECRET,
		});
		const report = await runResolverComponentConformance({
			component,
			productId: "sftp/static-file",
			upstream: bridge.transport,
			desired: {
				remotePath: "/var/www/index.html",
				content: "v1",
				digest: sha("v1"),
			},
			changed: {
				remotePath: "/var/www/index.html",
				content: "v2",
				digest: sha("v2"),
				mode: "0640",
			},
			...OWNERS,
			credentialRef: CREDENTIAL_REF,
			credentialMaterial: [`Bearer ${SECRET}`],
		});
		expect(failedChecks(report)).toEqual([]);
	});

	it("refuses content that does not hash to its declared digest", async () => {
		const references = [
			{
				reference: httpArtifactUpload([
					{ host: "static.example.net", credential: true },
				]),
				productId: "http/artifact-upload",
				mode: "conductor" as const,
				upstream: createFakeUploadEndpoint({
					host: "static.example.net",
					token: SECRET,
				}).transport,
				desired: (content: string, digest: string) => ({
					uploadUrl: "https://static.example.net/site/index.html",
					artifactDigest: digest,
					content,
				}),
			},
			{
				reference: sftpStatic(),
				productId: "sftp/static-file",
				mode: "agent" as const,
				upstream: createFakeSftpBridge({
					host: "sftp-bridge.hobo.local",
					token: SECRET,
				}).transport,
				desired: (content: string, digest: string) => ({
					remotePath: "/var/www/index.html",
					content,
					digest,
				}),
			},
		];
		for (const target of references) {
			const built = buildReferenceComponent(target.reference);
			const { component } = await hosted(
				built.manifestJson,
				target.reference.guest,
				target.reference.source,
				{ mode: target.mode },
			);
			const resolver = componentResolvers({ components: [component] })
				.filter(isComponentResolver)
				.find((candidate) => candidate.productId === target.productId);
			if (!resolver) throw new Error(`no resolver for ${target.productId}`);
			const request = (desired: JsonObject, physicalId?: string) => ({
				ref: {
					slot: resolver.resourceClass.slot,
					productId: target.productId,
					logicalId: "digest",
					...(physicalId === undefined ? undefined : { physicalId }),
				},
				desired,
				credentialRef: CREDENTIAL_REF,
			});
			const first = await resolver.reconcile(
				request(target.desired("v1", sha("v1"))),
				target.upstream,
			);
			await expect(
				resolver.reconcile(
					request(target.desired("v2", sha("v1")), first.physicalId),
					target.upstream,
				),
				target.productId,
			).rejects.toThrow(/component\.guest-rejected/u);
		}
	});

	it("sftp-static refuses to load in conductor mode (agent-only bridge)", async () => {
		const reference = sftpStatic();
		const built = buildReferenceComponent(reference);
		await expect(
			hosted(built.manifestJson, reference.guest, reference.source),
		).rejects.toThrow(/component.manifest-invalid/u);
	});
});

describe("conformance kit: contract violations fail the named check", () => {
	const sftpReport = async (
		change: (component: LoadedResolverComponent) => LoadedResolverComponent,
		read: (
			honest: ResolverGuestExports,
			host: ResolverGuestImports,
			request: WitResolveRequest,
		) => ReturnType<ResolverGuestExports["read"]>,
	) => {
		const reference = sftpStatic();
		const guest = defineResolverGuest((host) => {
			const honest = reference.guest.instantiate(host);
			return { ...honest, read: (request) => read(honest, host, request) };
		});
		const { component } = await hosted(
			buildReferenceComponent(reference).manifestJson,
			guest,
			reference.source,
			{ mode: "agent" },
		);
		const file = (content: string) => ({
			remotePath: "/var/www/index.html",
			content,
			digest: sha(content),
		});
		return runResolverComponentConformance({
			component: change(component),
			productId: "sftp/static-file",
			upstream: createFakeSftpBridge({
				host: "sftp-bridge.hobo.local",
				token: SECRET,
			}).transport,
			desired: file("v1"),
			changed: file("v2"),
			...OWNERS,
			credentialRef: CREDENTIAL_REF,
			credentialMaterial: [`Bearer ${SECRET}`],
		});
	};
	const asLoaded = (component: LoadedResolverComponent) => component;

	it("a component that hides an existing file fails ownership.foreign-refused", async () => {
		const report = await sftpReport(asLoaded, async () => ok(null));
		expect(failedChecks(report)).toContain("ownership.foreign-refused");
	});

	it.each<readonly [string, (request: WitResolveRequest) => object]>([
		["owner", ({ owner }) => ({ owner })],
		[
			"physical id",
			({ ref }) =>
				ref.physicalId === null
					? {}
					: { outcome: outcome("noop", ref.physicalId, {}) },
		],
	])(
		"a read that copies the %s of its request fails ownership.foreign-refused",
		async (_label, copied) => {
			const report = await sftpReport(
				asLoaded,
				async (honest, _host, request) => {
					const result = await honest.read(request);
					return "ok" in result && result.ok !== null
						? ok({ ...result.ok, ...copied(request) })
						: result;
				},
			);
			expect(failedChecks(report)).toContain("ownership.foreign-refused");
		},
	);

	it("a read that sends a POST fails ownership.foreign-refused", async () => {
		const report = await sftpReport(asLoaded, async (honest, host, request) => {
			await host.send({
				method: "POST",
				url: "https://sftp-bridge.hobo.local:8443/v1/search",
				headers: [],
				body: null,
			});
			return honest.read(request);
		});
		expect(failedChecks(report)).toContain("ownership.foreign-refused");
	});

	it("a POST labelled observe that a host let through fails only ownership.foreign-refused", async () => {
		const report = await sftpReport(
			(component) => ({
				verified: component.verified,
				classes: component.classes,
				async invoke(operation, payload, scope) {
					if (operation === "read")
						await scope.transport?.({
							method: "POST",
							authority: "observe",
							url: "https://sftp-bridge.hobo.local:8443/v1/search",
							headers: {},
							timeoutMs: 1_000,
							maxResponseBytes: 1_024,
						});
					return component.invoke(operation, payload, scope);
				},
			}),
			(honest, _host, request) => honest.read(request),
		);
		expect(failedChecks(report)).toEqual(["ownership.foreign-refused"]);
	});

	it("a non-idempotent component fails reconcile.idempotent", async () => {
		const guest = defineResolverGuest(() => ({
			describe: async () => ({
				componentId: "acme-static",
				version: "1.2.3",
				classes: [
					{
						productId: "acme/site",
						slot: "web",
						retainedFields: ["replicas"],
						observeFields: ["tls.version", "cacheTtl"],
						directives: ["forceDelete"],
					},
				],
			}),
			reconcile: async () => ok(outcome("create", `site-${Math.random()}`, {})),
			read: async () => ok(null),
			delete: async () => ok(null),
			instances: async () => ok([]),
		}));
		const { component } = await hosted(manifestJson(), guest, "non-idempotent");
		const report = await runResolverComponentConformance({
			component,
			productId: "acme/site",
			upstream: async () => ({ status: 200, headers: {}, body: "" }),
			desired: { a: 1 },
			changed: { a: 2 },
			...OWNERS,
			credentialRef: CREDENTIAL_REF,
			credentialMaterial: [`Bearer ${SECRET}`],
		});
		expect(report.passed).toBe(false);
		expect(failedChecks(report)).toContain("reconcile.idempotent");
		expect(failedChecks(report)).toContain("read.observes");
	});
});
