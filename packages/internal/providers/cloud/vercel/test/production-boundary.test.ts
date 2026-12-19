import type { ResolveRequest } from "@hobo/core";
import { afterEach, describe, expect, it } from "vitest";
import {
	createVercelProvider,
	VERCEL_PROJECT_PRODUCT_ID,
	vercelResolvers,
} from "../src/index.js";
import { createFetchTransport } from "../src/transport.js";
import {
	discardPactWorld,
	expectPactWorldsHonoured,
	recordedPactWorld,
} from "./support/pact-git-and-preflight.js";

afterEach(expectPactWorldsHonoured);

const request: ResolveRequest = {
	ref: {
		slot: "web",
		productId: VERCEL_PROJECT_PRODUCT_ID,
		logicalId: "example",
		physicalId: "prj_expected",
	},
	desired: {},
	credentialRef: "hobo-secret://vercel/account",
};
function resolver(token = "scoped-material") {
	const value = vercelResolvers({
		teamId: "team_expected",
		resolveCredential: async () => token,
	}).find((candidate) => candidate.productId === VERCEL_PROJECT_PRODUCT_ID);
	if (!value) throw new Error("Vercel project resolver not registered");
	return value;
}

describe("Vercel production boundary", () => {
	it("does not treat static zero hints as verified zero-cost hosting", () => {
		for (const capability of createVercelProvider().capabilities)
			expect(
				capability.estimateCost({ port: capability.port }).pricingStatus,
			).toBe("unknown");
	});
	it("refuses foreign project identity or team before applying any mutation", async () => {
		for (const token of [
			"tok-boundary-foreign-project",
			"tok-boundary-foreign-team",
		]) {
			const { calls, transport } = recordedPactWorld();
			await expect(
				resolver(token).reconcile(request, transport),
			).rejects.toThrow(/identity|team/);
			expect(calls.map((call) => call.method)).toEqual(["GET"]);
		}
	});
	it("bounds a stalled body and keeps its mutation outcome ambiguous", async () => {
		const transport = createFetchTransport({
			fetchImpl: async () => new Response(new ReadableStream()),
		});
		await expect(
			transport.request({
				method: "POST",
				url: "https://api.vercel.com/v9/projects",
				headers: {},
				timeoutMs: 5,
				maxResponseBytes: 32,
			}),
		).rejects.toMatchObject({ code: "PROVIDER_OPERATION_AMBIGUOUS" });
	});
});

describe("Vercel older resource scope and replay defenses", () => {
	const edge = (token = "material") => {
		const value = vercelResolvers({
			resolveCredential: async () => token,
			teamId: "team_expected",
		}).find((r) => r.productId === "vercel.edge-config/v1");
		if (!value) throw new Error("missing edge resolver");
		return value;
	};
	const edgeRequest: ResolveRequest = {
		ref: {
			slot: "kv",
			productId: "vercel.edge-config/v1",
			logicalId: "flags",
			physicalId: "ecfg_owned",
		},
		desired: { slug: "flags" },
		credentialRef: "hobo-secret://vercel/account",
	};
	it.each(["tok-boundary-edge-foreign-id", "tok-boundary-edge-foreign-team"])(
		"refuses foreign edge config readback answered under %s before mutation",
		async (token) => {
			const { calls, transport } = recordedPactWorld();
			await expect(
				edge(token).reconcile(edgeRequest, transport),
			).rejects.toThrow(/identity|team/);
			expect(calls.map((call) => call.method)).toEqual(["GET"]);
		},
	);
	it("refuses an edge config readback that names no owning team before mutation", async () => {
		const methods: string[] = [];
		await expect(
			edge().reconcile(edgeRequest, async (call) => {
				methods.push(call.method);
				return {
					status: 200,
					headers: {},
					body: JSON.stringify({ id: "ecfg_owned", slug: "flags" }),
				};
			}),
		).rejects.toThrow(/identity|team/);
		expect(methods).toEqual(["GET"]);
	});
	it("does not allocate a new edge config after its pinned physical ID disappears", async () => {
		const { calls, transport } = recordedPactWorld();
		await expect(
			edge("tok-boundary-edge-gone").reconcile(edgeRequest, transport),
		).rejects.toThrow(/fresh allocation/);
		expect(calls.map((call) => call.method)).toEqual(["GET"]);
	});
	it("refuses ambiguous slug discovery instead of choosing the first account resource", async () => {
		const { calls, transport } = recordedPactWorld();
		await expect(
			edge("tok-boundary-edge-ambiguous").reconcile(
				{ ...edgeRequest, ref: { ...edgeRequest.ref, physicalId: undefined } },
				transport,
			),
		).rejects.toThrow(/multiple/);
		expect(calls.map((call) => call.method)).toEqual(["GET"]);
	});
	it("reports a Global Config read under an unrecorded credential as a fidelity violation", async () => {
		const { world, transport } = recordedPactWorld();
		discardPactWorld(world);
		await edge("tok-unrecorded")
			.reconcile(edgeRequest, transport)
			.catch(() => undefined);
		expect(world.fidelityViolations().map((v) => v.kind)).toEqual([
			"header-mismatch",
		]);
	});
	it("does not delete an edge config whose independent native read belongs to another team", async () => {
		const { calls, transport } = recordedPactWorld();
		await expect(
			edge("tok-boundary-edge-foreign-team").delete(edgeRequest, transport),
		).rejects.toThrow(/team/);
		expect(calls.map((call) => call.method)).toEqual(["GET"]);
	});
	it("requires a durable journal before creating a project even if name discovery finds nothing", async () => {
		const { calls, transport } = recordedPactWorld();
		const r = resolver("tok-boundary-no-project");
		await expect(
			r.reconcile(
				{
					...request,
					ref: { ...request.ref, physicalId: undefined },
					desired: { operationId: "deploy-1" },
				},
				transport,
			),
		).rejects.toThrow(/journal/);
		expect(calls.map((call) => call.method)).toEqual(["GET"]);
	});
	it("refuses unsupported desired fields before making provider calls", async () => {
		let called = false;
		await expect(
			resolver().reconcile(
				{ ...request, desired: { unsupported: true } },
				async () => {
					called = true;
					throw new Error("unexpected");
				},
			),
		).rejects.toThrow(/unsupported setting/);
		expect(called).toBe(false);
	});
});
