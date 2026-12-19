import { createHash, randomUUID } from "node:crypto";
import { fromJson } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { GithubReleasePinSchema } from "../src/_generated/provider_github_pb.js";
import {
	RELEASE_CDN as cdn,
	releaseWorld as fixture,
	releaseInteraction,
} from "./support/release-world.js";

const bytes = Uint8Array.of(0, 255, 1, 2, 3);
const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const otherDigest = `sha256:${"a".repeat(64)}`;
const assetsPage1 = "/releases/10/assets?per_page=100&page=1";
const assetsPage2 = "/releases/10/assets?per_page=100&page=2";
const binary = "/releases/assets/72";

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
		f.answer(
			"/releases?per_page=100&page=1",
			"List releases after release 10 left the first page",
		);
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
		expect(JSON.stringify(pin)).not.toContain(f.signature);
		expect(JSON.stringify(pin)).not.toContain(f.token);
		f.assertPactHonoured();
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
		f.assertPactHonoured();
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
			f.assertPactHonoured();
		}
		const f = fixture({ repositoryId: "777" });
		await expect(f.source.list()).rejects.toMatchObject({
			code: "WRONG_TARGET",
		});
		expect(f.paths).toEqual([""]);
		f.assertPactHonoured();
	});
	it("requires current independent evidence for mutable or digestless assets", async () => {
		let trusted = false;
		const f = fixture({
			trustedEvidence: async () =>
				trusted ? { digest, evidenceRef: otherDigest } : undefined,
		});
		f.answer("/releases/10", "Read a mutable release by numeric ID");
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
		f.answer("/releases/10", "Read the release by numeric ID");
		f.answer(assetsPage1, "Read an uploaded asset without a digest");
		await expect(f.source.select(selector)).rejects.toMatchObject({
			code: "UNTRUSTED_PUBLISHER",
		});
		trusted = true;
		expect((await f.source.select(selector)).digest).toBe(digest);
		f.assertPactHonoured();
	});
	it("never substitutes a new upload with the same name", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		f.answer(
			assetsPage2,
			"Read the second page after a same-name upload replaced asset 72",
		);
		await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
			code: "SOURCE_PENDING",
		});
		expect(f.paths.some((p) => p.startsWith("/releases/assets/"))).toBe(false);
		f.assertPactHonoured();
	});
	it("reacquires an expired redirect only once from the exact ID and reports bounded retry hints", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		f.answer(
			cdn,
			"Download the binary from an expired signed URL",
			"Download the binary from the signed URL",
		);
		await f.source.stream(pin, f.sink());
		expect(f.paths.filter((p) => p === "/releases/assets/72")).toHaveLength(2);
		for (const description of [
			"Request a binary that is not visible yet",
			"Request a binary while rate limited for thirty seconds",
		]) {
			f.answer(binary, description);
			await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
				code: "SOURCE_PENDING",
				retryAfterMs: 30000,
			});
		}
		expect(f.outcomes).toEqual(["committed", "aborted", "aborted"]);
		f.assertPactHonoured();
	});
	it("does not commit truncated, oversized, altered or misdeclared binary content", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		for (const description of [
			"Stream a truncated binary directly",
			"Stream an oversized binary directly",
			"Stream an altered binary directly",
			"Stream a binary that declares a shorter length",
		]) {
			f.answer(binary, description);
			await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
				code: "INTEGRITY_MISMATCH",
			});
		}
		expect(f.outcomes).toEqual(Array(4).fill("aborted"));
		f.assertPactHonoured();
	});
	it("refuses unapproved redirects, suppresses remote errors and obeys cancellation", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		for (const description of [
			"Request a binary redirected to an unrelated host",
			"Request a binary redirected to a foreign object store path",
			"Request a binary redirected over plain http",
		]) {
			f.answer(binary, description);
			await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
				code: "WRONG_TARGET",
			});
			expect(f.paths.at(-1)).toBe("/releases/assets/72");
		}
		f.failNext(binary, new Error(f.signature + f.token));
		await expect(f.source.stream(pin, f.sink())).rejects.toThrow(
			/^SOURCE_PENDING$/u,
		);
		const before = f.paths.length;
		await expect(
			f.source.stream(pin, f.sink(), AbortSignal.abort()),
		).rejects.toMatchObject({ code: "CANCELLED" });
		expect(f.paths).toHaveLength(before);
		f.assertPactHonoured();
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
		f.answer(assetsPage1, "Read an uploaded asset over the download limit");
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
		f.assertPactHonoured();
		other.assertPactHonoured();
	});
	it("limits signed URL refreshes and aborts staging on cancellation during a body read", async () => {
		const f = fixture();
		const pin = await f.source.select({ assetId: "72" });
		f.answer(cdn, "Download the binary from an expired signed URL");
		await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
			code: "SOURCE_PENDING",
		});
		expect(f.paths.filter((path) => path === cdn)).toHaveLength(2);
		const controller = new AbortController();
		f.answer(cdn, "Download the binary from the signed URL");
		f.stallAfter(cdn, 2);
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
		expect(f.cancelled()).toBe(true);
		expect(f.outcomes).toEqual(["aborted", "aborted"]);
		f.assertPactHonoured();
	});
	it("replays the GitHub release pact and returns only the retry decision", async () => {
		const rateLimited = [
			"Read the repository identity",
			"Read the release by numeric ID",
			"Read uploaded assets",
			"Request the selected binary",
		];
		const f = fixture();
		f.answer(assetsPage1, "Read uploaded assets");
		f.answer(binary, "Request the selected binary");
		const selecting = fixture();
		const pin = await selecting.source.select({ assetId: "72" });
		await expect(f.source.stream(pin, f.sink())).rejects.toMatchObject({
			code: "SOURCE_PENDING",
			retryAfterMs: 45000,
		});
		expect(f.calls()).toEqual(
			rateLimited.map((description) => releaseInteraction(description).request),
		);
		expect(f.outcomes).toEqual(["aborted"]);
		f.assertPactHonoured();
		selecting.assertPactHonoured();
	});
});
