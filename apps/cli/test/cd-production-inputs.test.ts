import { randomUUID } from "node:crypto";
import { chmod } from "node:fs/promises";
import { APPLICATION_DECLARATION_HASH } from "@hobo/cd-core/ingest";
import { CI_RESULT_EVENT } from "@hobo/cd-core/sources";
import { expect, it, onTestFinished, vi } from "vitest";
import { openProductionInputs } from "../src/cd-production-inputs.js";
import { stageReleaseApplication } from "../src/cd-release-sources.js";
import { openCdRuntime } from "../src/cd-runtime.js";
import { profile } from "./support/cd-production-profile.js";
import { published } from "./support/cd-release-inputs.js";

const { archive, fixture, mediaType } = published;
it.each(["https", "npm", "oci", "s3", "github", "git", "ci"] as const)(
	"adopts enrolled signed %s content and stages offline after restart",
	async (family) => {
		const { home, path } = await profile(family);
		const credential = randomUUID();
		const enrolled = await openProductionInputs(home, {
			async resolve(ref, scope) {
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
		});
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
			if (url.startsWith("https://github.com/acme/api.git/")) {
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
			if (url === "https://registry.npmjs.org/shop")
				return Response.json({
					name: "shop",
					versions: {
						"1.0.0": {
							name: "shop",
							version: "1.0.0",
							dist: {
								...published.dist,
								tarball: "https://registry.npmjs.org/shop/-/shop-1.0.0.tgz",
							},
						},
					},
				});
			if (url === "https://registry.npmjs.org/shop/-/shop-1.0.0.tgz")
				return new Response(archive);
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
