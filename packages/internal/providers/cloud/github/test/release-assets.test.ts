import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fromJson } from "@bufbuild/protobuf";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import { GithubReleasePinSchema } from "../src/_generated/provider_github_pb.js";
import {
	createGithubReleaseSource,
	type GithubReleaseSourceOptions,
} from "../src/release-assets.js";

const bytes = new TextEncoder().encode("site\n");
const digest =
	"sha256:ba1759da69db12eb17bd9914d1f27d9674eae0e2c47ea5fadef5bdf07de02d53";
const otherDigest = `sha256:${"a".repeat(64)}`;
const api = "https://api.github.com/repos/north/shop";
const cdn =
	"https://release-assets.githubusercontent.com/github-production-release-asset/42/item";
const signature = "synthetic-signature-0001";
const token = "installation-token-0001";
const ref = "github-app://north/shop";

const RELEASES_PACT_PATH = fileURLToPath(
	new URL("../contracts/provider-github-releases.pact.json", import.meta.url),
);
const RELEASES_PACT = parsePactDocument(
	JSON.parse(readFileSync(RELEASES_PACT_PATH, "utf8")),
	RELEASES_PACT_PATH,
);

const RELEASES = "GET /repos/north/shop/releases?per_page=100&page=1";
const RELEASE_10 = "GET /repos/north/shop/releases/10";
const ASSETS_PAGE_1 =
	"GET /repos/north/shop/releases/10/assets?per_page=100&page=1";
const ASSETS_PAGE_2 =
	"GET /repos/north/shop/releases/10/assets?per_page=100&page=2";
const ASSET_72 = "GET /repos/north/shop/releases/assets/72";

const RELEASE_STATES = {
	published: {},
	"newer-release-listed": {
		[RELEASES]: "list releases after a newer release was published",
	},
	"mutable-release": {
		[RELEASE_10]: "read a mutable release by numeric id",
	},
	"digestless-asset": {
		[ASSETS_PAGE_1]:
			"list the release's only asset, published without a digest",
	},
	"oversized-asset": {
		[ASSETS_PAGE_1]:
			"list the release's only asset, larger than the download limit",
	},
	"replaced-upload": {
		[ASSETS_PAGE_2]:
			"list the second page after the asset was replaced by a new upload of the same name",
	},
	"rate-limited": {
		[ASSETS_PAGE_1]: "list the release's only uploaded asset",
		[ASSET_72]:
			"request the selected binary while the installation is rate limited",
	},
} as const;

type ReleaseState = keyof typeof RELEASE_STATES;

function releaseLifecycle(initial: ReleaseState): PactLifecycle {
	return {
		initial,
		created: "published",
		creates: [],
		identity: "client-supplied",
		answers: RELEASE_STATES,
		transitions: {},
	};
}

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

function releaseWorld(state: ReleaseState): PactWorld {
	const world = pactBackedTransport(RELEASES_PACT, {
		lifecycle: releaseLifecycle(state),
	});
	worlds.push(world);
	return world;
}

function fixture(overrides: Partial<GithubReleaseSourceOptions> = {}) {
	const headers: string[] = [];
	const paths: string[] = [];
	const faults = new Map<string, () => Response | undefined>();
	let world = releaseWorld("published");
	const source = createGithubReleaseSource({
		credentialRef: ref,
		repositoryId: "42",
		installationId: 90,
		resolveInstallation: async (credentialRef) => ({
			credentialRef,
			installationId: 90,
			contents: "read",
			token,
		}),
		fetchImpl: async (input, init) => {
			const url = String(input);
			const h = new Headers(init?.headers);
			headers.push(
				[
					init?.method,
					init?.redirect,
					h.get("accept"),
					h.get("authorization") === null
						? "anonymous"
						: h.get("authorization") === `Bearer ${token}`
							? "installation"
							: "other",
				].join(" "),
			);
			const path =
				url === `${cdn}?sig=${signature}`
					? cdn
					: url.startsWith(api)
						? url.slice(api.length)
						: "unexpected";
			paths.push(path);
			return faults.get(path)?.() ?? world.fetchImpl(input, init);
		},
		...overrides,
	});
	const written: number[] = [];
	const outcomes: string[] = [];
	function sink() {
		return new WritableStream<Uint8Array>({
			write(chunk) {
				written.push(...chunk);
			},
			abort() {
				outcomes.push("aborted");
			},
			close() {
				outcomes.push("committed");
			},
		});
	}
	return {
		source,
		paths,
		headers,
		faults,
		written,
		outcomes,
		sink,
		enter(state: ReleaseState) {
			world = releaseWorld(state);
		},
	};
}

describe("GitHub Release asset reader", () => {
	it("resolves a unique uploaded ID across pages and reads it with a credential-free second hop", async () => {
		const f = fixture();
		expect((await f.source.list()).map((a) => a.assetId)).toEqual(["71", "72"]);
		await expect(f.source.select({ glob: "*.zip" })).rejects.toMatchObject({
			code: "AMBIGUOUS_ASSET",
		});
		const pin = await f.source.select({ tag: "v2", assetId: "72" });
		expect(pin).toEqual({
			asset: {
				repositoryId: "42",
				releaseId: "10",
				tag: "v2",
				assetId: "72",
				name: "site.zip",
				size: bytes.length,
				immutable: true,
				draft: false,
				prerelease: false,
				publishedDigest: digest,
			},
			digest,
		});
		f.enter("newer-release-listed");
		await expect(f.source.stream(pin, f.sink())).resolves.toEqual(pin);
		expect(f.written).toEqual([...bytes]);
		expect(f.outcomes).toEqual(["committed"]);
		expect(f.headers[0]).toBe(
			"GET manual application/vnd.github+json installation",
		);
		expect(f.headers.slice(-2)).toEqual([
			"GET manual application/octet-stream installation",
			"GET manual application/octet-stream anonymous",
		]);
		expect(JSON.stringify(pin)).not.toContain(signature);
		expect(JSON.stringify(pin)).not.toContain(token);
	});
	it("excludes generated archives and opts in to draft and prerelease records independently", async () => {
		const f = fixture({ includePrereleases: true, includeDrafts: true });
		expect((await f.source.list()).map((a) => a.assetId)).toEqual([
			"71",
			"72",
			"11",
			"12",
		]);
		await expect(
			f.source.select({ name: "Source code (zip)" }),
		).rejects.toMatchObject({ code: "SOURCE_PENDING" });
	});
	it("requires the configured authorized installation and the repository's immutable identity", async () => {
		for (const wrong of [
			{ installationId: 91 },
			{ contents: "none" },
			{ credentialRef: "github-app://south/shop" },
		] as const) {
			const f = fixture({
				resolveInstallation: async (credentialRef) => ({
					credentialRef,
					installationId: 90,
					contents: "read",
					token: randomUUID(),
					...wrong,
				}),
			});
			await expect(f.source.list()).rejects.toMatchObject({
				code: "WRONG_TARGET",
			});
			expect(f.paths).toEqual([]);
		}
		const f = fixture({ repositoryId: "777" });
		await expect(f.source.list()).rejects.toMatchObject({
			code: "WRONG_TARGET",
		});
		expect(f.paths).toEqual([""]);
	});
	it("requires current independent evidence for mutable or digestless assets", async () => {
		let trusted = false;
		const f = fixture({
			trustedEvidence: async () =>
				trusted ? { digest, evidenceRef: otherDigest } : undefined,
		});
		f.enter("mutable-release");
		const selector = { releaseId: "10", assetId: "72" };
		await expect(f.source.select(selector)).rejects.toMatchObject({
			code: "UNTRUSTED_PUBLISHER",
		});
		trusted = true;
		const pin = await f.source.select(selector);
		expect(pin.evidenceRef).toBe(otherDigest);
		trusted = false;
		await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
			code: "UNTRUSTED_PUBLISHER",
		});
		expect(f.written).toEqual([]);
		f.enter("digestless-asset");
		await expect(f.source.select(selector)).rejects.toMatchObject({
			code: "UNTRUSTED_PUBLISHER",
		});
		trusted = true;
		expect((await f.source.select(selector)).digest).toBe(digest);
	});
	it("never substitutes a new upload with the same name", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		f.enter("replaced-upload");
		await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
			code: "SOURCE_PENDING",
		});
		expect(f.paths.some((p) => p.startsWith("/releases/assets/"))).toBe(false);
	});
	it("reacquires an expired redirect only once from the exact ID and reports bounded retry hints", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		let count = 0;
		f.faults.set(cdn, () =>
			++count === 1 ? new Response(null, { status: 403 }) : undefined,
		);
		await f.source.stream(pin, f.sink());
		expect(f.paths.filter((p) => p === "/releases/assets/72")).toHaveLength(2);
		for (const status of [404, 429]) {
			f.faults.set(
				"/releases/assets/72",
				() => new Response(null, { status, headers: { "retry-after": "30" } }),
			);
			await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
				code: "SOURCE_PENDING",
				retryAfterMs: 30000,
			});
		}
		expect(f.outcomes).toEqual(["committed", "aborted", "aborted"]);
	});
	it("does not commit truncated, oversized, altered or misdeclared binary content", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		for (const response of [
			new Response(bytes.slice(1)),
			new Response(new Uint8Array(6)),
			new Response(new Uint8Array(5)),
			new Response(bytes, { headers: { "content-length": "4" } }),
		]) {
			f.faults.set("/releases/assets/72", () => response);
			await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
				code: "INTEGRITY_MISMATCH",
			});
		}
		expect(f.outcomes).toEqual(Array(4).fill("aborted"));
	});
	it("refuses unapproved redirects, suppresses remote errors and obeys cancellation", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		for (const location of [
			"https://example.org/file",
			"https://objects.githubusercontent.com/foreign",
			"http://release-assets.githubusercontent.com/github-production-release-asset/42/a",
		]) {
			f.faults.set("/releases/assets/72", () =>
				Response.redirect(`${location}?sig=${signature}`),
			);
			await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
				code: "WRONG_TARGET",
			});
			expect(f.paths.at(-1)).toBe("/releases/assets/72");
		}
		f.faults.set("/releases/assets/72", () => {
			throw new Error(signature + token);
		});
		await expect(f.source.stream(pin, f.sink())).rejects.toThrow(
			/^SOURCE_PENDING$/u,
		);
		const before = f.paths.length;
		await expect(
			f.source.stream(pin, f.sink(), AbortSignal.abort()),
		).rejects.toMatchObject({ code: "CANCELLED" });
		expect(f.paths).toHaveLength(before);
	});

	it("refuses an over-limit download, inconsistent independent evidence and a changed pin before sending bytes", async () => {
		const selector = { releaseId: "10", assetId: "72" };
		const f = fixture();
		const pin = await f.source.select(selector);
		const decoded = fromJson(
			GithubReleasePinSchema,
			JSON.parse(JSON.stringify(pin)),
		);
		expect(decoded.asset?.assetId).toBe(72n);
		expect(decoded.digest).toBe(digest);
		await expect(
			f.source.stream({ ...pin, digest: otherDigest }, f.sink()),
		).rejects.toMatchObject({ code: "INTEGRITY_MISMATCH" });
		f.enter("oversized-asset");
		await expect(f.source.select(selector)).rejects.toMatchObject({
			code: "LIMIT_EXCEEDED",
		});
		expect(f.paths.some((p) => p.startsWith("/releases/assets/"))).toBe(false);
		const other = fixture({
			trustedEvidence: async () => ({
				digest: otherDigest,
				evidenceRef: digest,
			}),
		});
		await expect(other.source.select(selector)).rejects.toMatchObject({
			code: "INTEGRITY_MISMATCH",
		});
	});
	it("limits signed URL refreshes and aborts staging on cancellation during a body read", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		f.faults.set(cdn, () => new Response(null, { status: 403 }));
		await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
			code: "SOURCE_PENDING",
		});
		expect(f.paths.filter((path) => path === cdn)).toHaveLength(2);
		const controller = new AbortController();
		let cancelled = false;
		f.faults.set(
			cdn,
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(control) {
							control.enqueue(bytes.slice(0, 2));
						},
						cancel() {
							cancelled = true;
						},
					}),
				),
		);
		const sink = new WritableStream<Uint8Array>({
			write() {
				controller.abort();
			},
			abort() {
				f.outcomes.push("aborted");
			},
		});
		await expect(
			f.source.stream(pin, sink, controller.signal),
		).rejects.toMatchObject({ code: "CANCELLED" });
		expect(cancelled).toBe(true);
		expect(f.outcomes).toEqual(["aborted", "aborted"]);
	});
	it("replays the rate-limited binary request from the pact and returns only the retry decision", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		f.enter("rate-limited");
		await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
			code: "SOURCE_PENDING",
			retryAfterMs: 45000,
		});
		expect(f.paths.slice(-4)).toEqual([
			"",
			"/releases/10",
			"/releases/10/assets?per_page=100&page=1",
			"/releases/assets/72",
		]);
		expect(f.outcomes).toEqual(["aborted"]);
	});
	it("reports a request carrying a token the pact does not record as a fidelity violation", async () => {
		const world = pactBackedTransport(RELEASES_PACT, {
			lifecycle: releaseLifecycle("published"),
		});
		const source = createGithubReleaseSource({
			credentialRef: ref,
			repositoryId: "42",
			installationId: 90,
			resolveInstallation: async (credentialRef) => ({
				credentialRef,
				installationId: 90,
				contents: "read",
				token: "installation-token-other",
			}),
			fetchImpl: world.fetchImpl,
		});
		await source.list();
		expect(world.countUnmatched()).toBe(0);
		expect(
			world.fidelityViolations().map((v) => `${v.kind} ${v.path}`),
		).toContain("header-mismatch /repos/north/shop");
	});
});
