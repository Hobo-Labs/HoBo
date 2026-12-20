import { parseMemberId } from "@hobo/fleet-core";
import { describe, expect, it } from "vitest";
import {
	createHttpTransport,
	stageReleaseContent,
} from "../../src/agent/index.js";
import { sha256Digest } from "../../src/artifacts/digest.js";
import {
	createFeedJournal,
	FEED_ROUTES,
	RELEASE_CHUNK_BYTES,
	type ReleaseContentAuthority,
	type ReleaseRange,
} from "../../src/feed/index.js";
import {
	asCamp,
	createMemoryArtifacts,
	ctxAt,
	resolvedFor,
	TENANT,
} from "../feed/fakes.js";
import { BASE_URL, createStation, provisionAgent } from "../feed/harness.js";

const campId = "eu-1";
const hash = (text: string) => sha256Digest(Buffer.from(text));
const releaseId = hash("checkout");
const bytes = Buffer.alloc(RELEASE_CHUNK_BYTES + 37, 255);
bytes[0] = 0;
const file = {
	path: "assets/icon.png",
	digest: sha256Digest(bytes),
	size: bytes.length,
};
const other = { path: "private.js", digest: hash("not selected"), size: 12 };

async function fixture(requireLease = false) {
	const state = {
		allowed: true,
		quota: 20 * RELEASE_CHUNK_BYTES,
		retained: true,
		revoke: false,
		drops: 0,
		readMs: 0,
		corrupt: false,
		planDigest: hash("plan"),
	};
	const offsets: number[] = [];
	const held = new Map<string, string>();
	const authority: ReleaseContentAuthority = {
		requireLease,
		leaseChanged(id, active) {
			if (active) held.set(id, active.reconcilerId);
			else held.delete(id);
		},
		async authorize(scope, ctx) {
			if (
				scope.tenant !== TENANT ||
				scope.campId !== campId ||
				scope.releaseId !== releaseId ||
				scope.freightId !== hash("freight") ||
				scope.reconcilerId !== ctx.principal.id
			)
				return;
			return {
				decision: {
					allowed: state.allowed,
					reason: state.allowed ? "AUTHORIZED" : "REVOKED",
					decisionId: hash("decision"),
				},
				planDigest: state.planDigest,
				expiresAt: ctx.now() + 60000,
				files: [file, other],
				retention: {
					digests: state.retained ? [file.digest, other.digest] : [],
				},
			};
		},
		async consume(scope) {
			if (scope.length > state.quota) return false;
			state.quota -= scope.length;
			return true;
		},
		async readRange(scope) {
			offsets.push(scope.offset);
			station.clock.advance(state.readMs);
			if (scope.offset && state.revoke) {
				const result = await station.enrollment.revoke(
					agent.reconcilerId,
					"withdrawn",
					ctxAt(station.clock),
				);
				if (!result.ok) throw new Error("unexpected revocation failure");
			}
			const content = await station.artifacts.get(scope.digest);
			if (!content) return;
			const chunk = Uint8Array.from(
				content.subarray(scope.offset, scope.offset + scope.length),
			);
			if (state.corrupt) chunk.fill(1);
			return chunk;
		},
	};
	const station = await createStation({ releaseContent: authority });
	const set = await station.desired.publish(campId, resolvedFor(campId));
	set.freightId = hash("freight");
	station.artifacts.blobs.set(file.digest, bytes);
	station.artifacts.blobs.set(other.digest, Buffer.from("not selected"));
	const agent = await provisionAgent(station);
	const local = createMemoryArtifacts();
	const selection = { campId, setId: set.setId, releaseId, files: [file] };
	const request: ReleaseRange = {
		tenant: TENANT,
		campId,
		setId: set.setId,
		releaseId,
		...file,
		offset: 0,
		length: RELEASE_CHUNK_BYTES,
	};
	const transport = (remote = agent, credential?: () => Promise<string>) =>
		createHttpTransport({
			baseUrl: BASE_URL,
			reconcilerId: remote.reconcilerId,
			privateJwk: remote.device.signPrivateJwk,
			svid: remote.svid,
			credential,
			now: station.clock.now,
			http: async (req) => {
				const response = await station.http(req);
				if (
					req.url.endsWith(FEED_ROUTES.contentRead) &&
					offsets.at(-1) === RELEASE_CHUNK_BYTES &&
					state.drops > 0
				) {
					state.drops--;
					throw new Error("connection lost");
				}
				return response;
			},
		});
	const stage = () =>
		stageReleaseContent(transport(), local, selection, ctxAt(station.clock));
	const grant = async () => {
		const result = await transport().requestRange(request);
		if (!result.ok) throw new Error("expected release capability");
		return result.value;
	};
	return {
		held,
		station,
		state,
		agent,
		transport,
		request,
		grant,
		stage,
		local,
		offsets,
	};
}

describe("enrolled release transfer", () => {
	it("shares only an overlapping Fleet refresh and signs each range request separately", async () => {
		const { agent, station, transport, request } = await fixture();
		const memberId = parseMemberId(agent.reconcilerId);
		let generation = 1;
		let refreshes = 0;
		let offline = false;
		const client = transport(agent, async () => {
			refreshes++;
			if (offline) throw new Error("Fleet unavailable");
			const svid = await station.fleet.credentials(
				agent.device,
				memberId,
				generation,
			);
			generation++;
			return svid;
		});
		const range = { ...request, length: 1 };
		const grants = await Promise.all(
			Array.from({ length: 8 }, () => client.requestRange(range)),
		);
		const member = await station.fleet.fleet.assertMemberActive(memberId);
		const proofs = station.exchanges
			.filter(({ request }) => request.url.endsWith(FEED_ROUTES.contentGrant))
			.map(({ request }) => request.headers.dpop);
		expect({
			refreshes,
			member: member.ok ? "active" : member.error.code,
			issued: grants.filter((grant) => grant.ok).length,
			proofs: new Set(proofs).size,
		}).toEqual({ refreshes: 1, member: "active", issued: 8, proofs: 8 });
		const grant = grants[0];
		if (!grant?.ok) throw new Error("expected release capability");
		offline = true;
		expect(await client.readRange(range, grant.value)).toMatchObject({
			ok: false,
			reasons: [{ code: "svid-required" }],
		});
		offline = false;
		expect(await client.readRange(range, grant.value)).toEqual({
			ok: true,
			value: Uint8Array.of(0),
		});
		expect(refreshes).toBe(3);
	});

	it("resumes ten dropped replies at the last verified offset and stages exactly one selected blob", async () => {
		const f = await fixture();
		expect(f.local.blobs.size).toBe(0);
		f.state.drops = 10;
		expect(await f.stage()).toEqual({
			ok: true,
			value: new Map([[file.path, file.digest]]),
		});
		expect(f.offsets).toEqual([0, ...Array(11).fill(RELEASE_CHUNK_BYTES)]);
		expect(f.local.blobs.size).toBe(1);
		const saved = await f.local.get(file.digest);
		expect(saved && sha256Digest(saved)).toBe(file.digest);
		expect(await f.local.has(other.digest)).toBe(false);
		for (const { request, body } of f.station.exchanges.filter((row) =>
			row.request.url.includes("/release-content/"),
		)) {
			expect(request.headers.authorization).toMatch(/^DPoP /u);
			expect(request.headers.dpop).toBeTruthy();
			expect(body).not.toContain("owner://");
			expect(body).not.toContain("PRIVATE KEY");
		}
	});

	it("does not expose metadata on an operator read or unauthenticated agent route", async () => {
		const { station } = await fixture();
		for (const method of ["GET", "POST"])
			for (const path of [FEED_ROUTES.contentGrant, FEED_ROUTES.contentRead]) {
				const response = await station.handler.handle(
					{ path, method, headers: {}, body: new TextEncoder().encode("{}") },
					new AbortController().signal,
				);
				expect(response.status).toBe(404);
				expect(response.body).toEqual(new Uint8Array());
			}
	});

	it("binds capability to the active device, tenant, Camp, Set, release, file, plan and exact byte interval", async () => {
		const f = await fixture();
		const proof = await f.grant();
		const second = await provisionAgent(f.station);
		expect((await f.transport(second).readRange(f.request, proof)).ok).toBe(
			false,
		);
		for (const change of [
			{ tenant: "south" },
			{ campId: "eu-2" },
			{ setId: "other" },
			{ releaseId: hash("changed") },
			{ digest: other.digest },
			{ path: other.path },
			{ offset: 1 },
			{ length: 32 },
			{ size: 1 },
		]) {
			expect(
				(await f.transport().readRange({ ...f.request, ...change }, proof)).ok,
			).toBe(false);
			expect(f.station.exchanges.at(-1)?.body).toBe("");
		}
		expect(
			(
				await f
					.transport()
					.readRange(f.request, { ...proof, expiresAt: proof.expiresAt + 1 })
			).ok,
		).toBe(false);
		f.state.planDigest = hash("revised");
		expect((await f.transport().readRange(f.request, proof)).ok).toBe(false);
		expect(f.offsets).toHaveLength(0);
	});

	it("refuses expiry at equality, a superseding Set and a withdrawn approval", async () => {
		const f = await fixture();
		const proof = await f.grant();
		f.station.clock.advance(proof.expiresAt - f.station.clock.now());
		expect((await f.transport().readRange(f.request, proof)).ok).toBe(false);
		const fresh = await f.grant();
		f.state.allowed = false;
		expect((await f.transport().readRange(f.request, fresh)).ok).toBe(false);
		f.state.allowed = true;
		await f.station.desired.publish(campId, resolvedFor(campId, ["new"]));
		expect((await f.transport().readRange(f.request, fresh)).ok).toBe(false);
		expect(f.offsets).toHaveLength(0);
	});

	it("requires the signed device to hold the same live Camp fence through the read", async () => {
		const f = await fixture(true);
		const { reconcilerId } = f.agent;
		const transport = f.transport();
		const request = {
			reconcilerId,
			campId: asCamp(campId),
			holderId: "machine",
			ttlMs: 2000,
		};
		const journal = createFeedJournal({
			tenant: TENANT,
			store: f.station.store,
		});
		const beforeRestart = await journal.claim(request);
		if (!beforeRestart.ok) throw new Error("Missing prior lease");
		expect((await transport.requestRange(f.request)).ok).toBe(false);
		const renewed = await transport.renew(beforeRestart.value);
		if (!renewed.ok) throw new Error("Missing renewed lease");
		expect(f.held.get(campId)).toBe(reconcilerId);
		const capability = await f.grant();
		const second = await provisionAgent(f.station);
		expect((await f.transport(second).requestRange(f.request)).ok).toBe(false);
		await transport.release(renewed.value);
		expect(f.held.size).toBe(0);
		expect((await transport.requestRange(f.request)).ok).toBe(false);
		const next = await transport.claim(request);
		if (!next.ok) throw new Error("Missing second lease");
		expect(f.held.get(campId)).toBe(reconcilerId);
		expect((await transport.readRange(f.request, capability)).ok).toBe(false);
		const current = await f.grant();
		expect((await transport.readRange(f.request, current)).ok).toBe(true);
		f.state.readMs = request.ttlMs;
		expect((await transport.readRange(f.request, current)).ok).toBe(false);
		expect(f.station.exchanges.at(-1)?.body).toBe("");
		expect((await transport.requestRange(f.request)).ok).toBe(false);
		const final = await transport.claim(request);
		if (!final.ok) throw new Error("Missing final lease");
		const proof = await f.grant();
		await journal.release(final.value);
		expect((await transport.readRange(f.request, proof)).ok).toBe(false);
		expect(f.station.exchanges.at(-1)?.body).toBe("");
		expect(f.offsets).toEqual([0, 0]);
		expect(f.held.size).toBe(0);
	});

	it("revalidates enrollment after reading each chunk and denies future reads immediately", async () => {
		const f = await fixture();
		f.state.revoke = true;
		expect((await f.stage()).ok).toBe(false);
		expect(f.offsets).toEqual([0, RELEASE_CHUNK_BYTES]);
		expect(f.station.exchanges.at(-1)?.body).toBe("");
		expect((await f.transport().requestRange(f.request)).ok).toBe(false);
		expect(f.local.blobs.size).toBe(0);
	});

	it.each([
		{ quota: RELEASE_CHUNK_BYTES },
		{ retained: false },
		{ corrupt: true },
		{ drops: 11 },
	])(
		"never commits unverified, exhausted or incomplete bytes %j",
		async (change) => {
			const f = await fixture();
			Object.assign(f.state, change);
			expect((await f.stage()).ok).toBe(false);
			expect(f.local.blobs.size).toBe(0);
		},
	);
});
