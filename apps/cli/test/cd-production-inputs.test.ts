import { randomUUID } from "node:crypto";
import { chmod, writeFile } from "node:fs/promises";
import { APPLICATION_DECLARATION_HASH } from "@hobo/cd-core/ingest";
import {
	CI_RESULT_EVENT,
	SOURCE_CREDENTIAL_SCOPE,
} from "@hobo/cd-core/sources";
import { expect, it, onTestFinished, vi } from "vitest";
import { openProductionInputs } from "../src/cd-production-inputs.js";
import { stageReleaseApplication } from "../src/cd-release-sources.js";
import { openCdRuntime } from "../src/cd-runtime.js";
import { registryBinding } from "../src/cd-source-registry.js";
import { profile } from "./support/cd-production-profile.js";
import { published } from "./support/cd-release-inputs.js";

const { archive, fixture, mediaType } = published;

const access = { credentialRef: "owner://HOBO_CD_SOURCE_TEAM" };
const customNpm = "https://packages.example.org:9443/team";
const customGit = "https://git.example.org/release/team/app.git";
const customOci = "https://registry.example.org";
const tokenRealm = "https://login.example.org/protocol/token";
const custom = {
	privateNpm: {
		kind: "npm",
		registry: customNpm,
		name: "@team/shop",
		access,
		scope: `source:npm:${customNpm}|@team/shop`,
	},
	privateGit: {
		kind: "git",
		repository: customGit,
		access: { ...access, username: "reader" },
		scope: `source:git:${customGit}`,
	},
	privateOci: {
		kind: "oci",
		registry: customOci,
		tokenRealm,
		access: { ...access, username: "reader" },
		scope: "source:oci:registry.example.org/team/shop",
	},
	githubGit: {
		kind: "git",
		githubApp: { installationId: 90, repositoryId: "42" },
		scope: "cd-release-asset:90:42",
	},
} as const;
it.each([
	"https",
	"npm",
	"oci",
	"s3",
	"github",
	"git",
	"ci",
	"privateNpm",
	"privateOci",
	"privateGit",
	"githubGit",
] as const)(
	"adopts enrolled signed %s content and stages offline after restart",
	async (family) => {
		const customSource =
			family === "privateNpm" ||
			family === "privateOci" ||
			family === "privateGit" ||
			family === "githubGit";
		const variant = customSource ? custom[family] : undefined;
		const { home, path, body } = structuredClone(
			await profile(customSource ? custom[family].kind : family),
		);
		if (variant) {
			const { scope, ...settings } = variant;
			const input = body.candidates[0]?.outputs[0]?.input;
			if (!input || !scope) throw new Error("Missing configuration");
			Object.assign(input, settings);
			await writeFile(path, JSON.stringify(body));
		}
		const basic = (username: string) =>
			`Basic ${Buffer.from(`${username}:${credential}`).toString("base64")}`;
		const issued = randomUUID();
		const credential = randomUUID();
		const enrolled = await openProductionInputs(
			home,
			{
				async resolve(ref, scope) {
					if (
						variant &&
						family !== "githubGit" &&
						ref === access.credentialRef &&
						scope === variant.scope
					)
						return { token: credential };
					if (
						ref === "github-app://acme/api" &&
						scope === "cd-release-asset:90:42"
					)
						return { token: credential };
					if (
						ref === "owner://HOBO_CD_SOURCE_BUCKET" &&
						scope.startsWith("source:s3:111122223333:")
					)
						return {
							token: JSON.stringify({
								accessKeyId: "AKIDEXAMPLE",
								secretAccessKey: credential,
							}),
						};
					throw new Error("Wrong credential scope");
				},
			},
			{
				async resolve() {
					return ["93.184.216.34"];
				},
				async get({ url, headers }) {
					return transfer(url, { method: "GET", headers });
				},
				async uploadPack({ url, headers, body }) {
					return transfer(url, {
						method: "POST",
						headers,
						body: Buffer.from(body),
					});
				},
			},
		);
		if (!enrolled) throw new Error("Missing enrollment");
		let reads = 0;
		let connected = true;
		const transfer = (url: string, init?: RequestInit) => {
			reads++;
			if (!connected) throw new Error("Disconnected");
			if (
				url.startsWith(
					"https://s3.us-east-1.amazonaws.com/publisher-outputs/shop/site.tgz?versionId=saved",
				)
			) {
				expect(new Headers(init?.headers).get("authorization")).toMatch(
					/^AWS4-HMAC-SHA256 /,
				);
				return new Response(archive, {
					headers: { "content-type": mediaType, "x-amz-version-id": "saved" },
				});
			}
			const auth = new Headers(init?.headers).get("authorization");
			if (
				url.startsWith(`${customGit}/`) ||
				url.startsWith("https://github.com/acme/api.git/")
			) {
				expect(auth).toBe(
					family === "githubGit"
						? basic("x-access-token")
						: family === "privateGit"
							? basic("reader")
							: null,
				);
				const { git } = fixture;
				const body = String(init?.body ?? "");
				const data =
					init?.method === "GET"
						? git.hello
						: body.includes("command=ls-refs")
							? git.refs
							: body.includes("filter blob:limit=")
								? git.body
								: git.metadata;
				return new Response(Buffer.from(data, "latin1"));
			}
			if (url.startsWith("https://api.github.com/repos/acme/api")) {
				expect(new Headers(init?.headers).get("authorization")).toBe(
					`Bearer ${credential}`,
				);
				switch (url.slice("https://api.github.com/repos/acme/api".length)) {
					case "":
						return Response.json({ id: 42, full_name: "acme/api" });
					case "/releases/10":
						return Response.json({
							id: 10,
							tag_name: "v1",
							draft: false,
							prerelease: false,
							immutable: true,
						});
					case "/releases/10/assets?per_page=100&page=1":
						return Response.json([
							{
								id: 72,
								name: "site.tgz",
								state: "uploaded",
								size: archive.length,
								digest: published.digest,
							},
						]);
					case "/releases/assets/72":
						return new Response(archive);
				}
			}
			if (url === fixture.location)
				return new Response(archive, {
					headers: { "content-type": mediaType },
				});
			if (family === "privateOci") {
				if (url.startsWith(`${tokenRealm}?`)) {
					expect(auth).toBe(basic("reader"));
					expect(new URL(url).searchParams.get("scope")).toBe(
						"repository:team/shop:pull",
					);
					return Response.json({ token: issued });
				}
				expect(url.startsWith(`${customOci}/v2/team/shop/`)).toBe(true);
				if (!auth)
					return new Response(null, {
						status: 401,
						headers: {
							"www-authenticate": `Bearer realm="${tokenRealm}",service="registry.example.org",scope="repository:team/shop:pull"`,
						},
					});
				expect(auth).toBe(`Bearer ${issued}`);
			}
			const registry =
				family === "privateNpm" ? customNpm : "https://registry.npmjs.org";
			const name = family === "privateNpm" ? "@team/shop" : "shop";
			const tarball = `${registry}/${name}/-/shop-1.0.0.tgz`;
			if (family === "privateNpm") expect(auth).toBe(`Bearer ${credential}`);
			if (url === `${registry}/${name.replace("/", "%2f")}`)
				return Response.json({
					name,
					versions: {
						"1.0.0": {
							name,
							version: "1.0.0",
							dist: {
								...published.dist,
								tarball,
							},
						},
					},
				});
			if (url === tarball) return new Response(archive);
			const bytes = published.routes.get(
				url.replace("https://ghcr.io/", "https://registry.example.org/"),
			);
			return bytes === undefined
				? new Response(null, { status: 404 })
				: new Response(
						url.endsWith(published.digest)
							? archive
							: Buffer.from(bytes, "utf8"),
					);
		};
		vi.stubGlobal("fetch", (url: URL, init: RequestInit) => {
			expect(["manual", "error"]).toContain(init.redirect);
			return Promise.resolve(transfer(String(url), init));
		});
		onTestFinished(() => {
			vi.unstubAllGlobals();
		});
		const { applicationSources } = enrolled.runtime;
		if (!applicationSources.httpIndexResolution)
			throw new Error("Missing transport");
		const options = {
			env: {},
			home,
			cwd: home,
			simulate: false,
			now: () => Date.UTC(2026, 10, 1, 9, 31),
		};
		Object.assign(applicationSources.httpIndexResolution, {
			transport: {
				async resolve() {
					return ["93.184.216.34"];
				},
				async get({ url }: { url: string }) {
					return transfer(url);
				},
			},
		});
		const opened = await openCdRuntime({ ...options, ...enrolled.runtime });
		if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
		const runtime = opened.value;
		try {
			const { ctx } = runtime;
			if (family === "ci") {
				await runtime.store.append(
					"pipeline/site",
					[
						{
							type: CI_RESULT_EVENT,
							data: {
								detail: JSON.stringify({
									id: "run-12",
									repository: published.repository,
									pipelineId: "site-pipeline",
									runAttempt: 2,
									result: {
										id: "run-12",
										status: "passed",
										artifacts: [
											{
												path: "site.tgz",
												sha256: published.digest.slice(7),
												data: archive.toString("base64"),
											},
											{
												path: "declaration.json",
												sha256: APPLICATION_DECLARATION_HASH.slice(7),
												data: published.plain.toString("base64"),
											},
										],
									},
								}),
							},
						},
					],
					{ expectedSeq: 0, tenant: ctx.tenant, actor: ctx.principal },
				);
			}
			const pin = await enrolled.inspect("shop", "site", ctx);
			if (!pin) throw new Error("Missing candidate");
			expect(pin.releaseId).toBe(fixture.id);
			expect(
				await enrolled.inspect("shop", "site", { ...ctx, tenant: "foreign" }),
			).toBeUndefined();
			expect(
				(await enrolled.adopt(runtime, "other", "site", pin.candidateId, ctx))
					.ok,
			).toBe(false);
			expect(
				(await enrolled.adopt(runtime, "shop", "site", fixture.id, ctx)).ok,
			).toBe(false);
			expect(reads).toBe(0);
			const result = await enrolled.adopt(
				runtime,
				"shop",
				"site",
				pin.candidateId,
				ctx,
			);
			expect(result, JSON.stringify(result)).toEqual({
				ok: true,
				value: { releaseId: fixture.id },
			});
			expect(JSON.stringify(result)).not.toContain(credential);
			if (family === "ci") expect(reads).toBe(0);
			else expect(reads).toBeGreaterThan(0);
		} finally {
			await runtime.close();
		}
		connected = false;
		const count = reads;
		const reload = await openProductionInputs(home);
		const reopened = await openCdRuntime({ ...options, ...reload?.runtime });
		if (!reopened.ok) throw new Error(JSON.stringify(reopened.reasons));
		try {
			const result = await stageReleaseApplication(
				reopened.value,
				fixture.id,
				"web",
			);
			expect(result.ok, JSON.stringify(result.ok ? [] : result.reasons)).toBe(
				true,
			);
			expect(reads).toBe(count);
			await chmod(path, 0o644);
			expect(
				await reload?.inspect("shop", "site", reopened.value.ctx),
			).toBeUndefined();
			expect(
				(await stageReleaseApplication(reopened.value, fixture.id, "web")).ok,
			).toBe(false);
		} finally {
			await reopened.value.close();
		}
	},
);

it("binds npm selection to the exact member version in a multi-version release", async () => {
	const { home, path, body } = await profile("npm");
	const candidate = body.candidates[0];
	if (!candidate) throw new Error("Missing selector");
	const release = { ...published.fixture.release, version: "2.0.0" };
	candidate.releaseJson = JSON.stringify(release);
	await writeFile(path, JSON.stringify(body));
	await expect(openProductionInputs(home)).rejects.toThrow(
		"Invalid CD release input configuration",
	);
	candidate.releaseJson = JSON.stringify({
		...release,
		members: release.members.map((member) => ({ ...member, version: "1.0.0" })),
	});
	await writeFile(path, JSON.stringify(body));
	expect(await openProductionInputs(home)).toBeDefined();
});

it("refuses an owner credential override on GitHub before requesting a credential", async () => {
	const { home, path, body } = structuredClone(await profile("git"));
	const input = body.candidates[0]?.outputs[0]?.input;
	if (!input) throw new Error("Missing Git input");
	Object.assign(input, { access });
	await writeFile(path, JSON.stringify(body));
	const resolve = vi.fn();
	await expect(openProductionInputs(home, { resolve })).rejects.toThrow(
		"Invalid release registry enrollment",
	);
	expect(resolve).not.toHaveBeenCalled();
});

it("refuses another package, registry realm, repository or stale enrollment before a network read", async () => {
	const lookup = vi.fn(async () => ["93.184.216.34"]);
	const unavailable = async () => {
		throw new Error("Unexpected network request");
	};
	const transport = {
		resolve: lookup,
		get: unavailable,
		uploadPack: unavailable,
	};
	const resolve = vi.fn();
	let active = true;
	const valid = async () => active;
	const npm = registryBinding({
		...custom.privateNpm,
		version: "1.0.0",
	}).access(valid, { resolve }, undefined, transport);
	const oci = registryBinding({
		...custom.privateOci,
		repository: "team/shop",
		manifest: published.digest,
		artifactType: "application/vnd.example.web.v1",
	}).access(valid, { resolve }, undefined, transport);
	const read = {
		method: "GET" as const,
		headers: {},
		timeoutMs: 3000,
		maxResponseBytes: 128,
	};
	await expect(
		npm.readTarball(
			{ ...read, url: `${customNpm}/@team/other/-/shop-1.0.0.tgz` },
			new AbortController().signal,
		),
	).rejects.toThrow("Source read refused");
	for (const url of [
		`https://outside.example.org/token?scope=repository:team/shop:pull`,
		`${tokenRealm}?scope=repository:team/shop:push`,
		`${customOci}/v2/team/other/blobs/${published.digest}`,
	])
		await expect(oci.http({ ...read, url })).rejects.toThrow(
			"Source read refused",
		);
	active = false;
	await expect(
		oci.http({
			...read,
			url: `${customOci}/v2/team/shop/blobs/${published.digest}`,
		}),
	).rejects.toThrow("Source read refused");
	await expect(
		oci.credentials.resolve(access.credentialRef, SOURCE_CREDENTIAL_SCOPE),
	).rejects.toThrow("Invalid release registry enrollment");
	expect(lookup).not.toHaveBeenCalled();
	expect(resolve).not.toHaveBeenCalled();
});
