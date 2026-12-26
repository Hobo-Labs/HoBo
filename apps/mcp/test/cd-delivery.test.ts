import { createHoboCli } from "@hobo/commands";
import { describe, expect, it, vi } from "vitest";
import pact from "../contracts/pacts/mcp-cd-review.pact.json" with {
	type: "json",
};
import {
	type AuthContext,
	CD_DELIVERY_VERBS,
	type CdDeliveryActor,
	capabilityForTool,
	cdAgentCapability,
	cdDeliveryCapability,
	cdEveryDeliveryCapability,
	createHoboMcpServer,
	type ToolCallInput,
} from "../src/index.js";

const [proposal, approval] = pact.interactions.filter(({ request }) =>
	["abort", "approve"].includes(request.input.args[0] ?? ""),
);
if (!proposal || !approval) throw new Error("The pact records no delivery");
const abort = proposal.request.input;
const receipt = {
	status: "proposed",
	verb: "abort",
	id: "proposal_0123456789abcdef01234567",
} as const;

function caller(
	...grants: ReturnType<typeof capabilityForTool>[]
): AuthContext {
	return {
		subject: "release-agent",
		tenant: "acme",
		principal: {
			kind: "agent",
			id: "release-agent",
			delegatedBy: { kind: "user", id: "operator" },
		},
		scope: grants.map(({ port, resource, verb }) => ({
			port,
			resource,
			verbs: [verb],
		})),
	};
}
const granted = caller(
	capabilityForTool("cd"),
	...CD_DELIVERY_VERBS.map((verb) => cdDeliveryCapability("checkout", verb)),
);

function fixture(
	actor: CdDeliveryActor = async () => ({ ok: true, receipt }),
	host = true,
) {
	const cli = createHoboCli({ commands: {} });
	const run = vi.fn(cli.run);
	const cdDelivery = vi.fn(actor);
	const server = createHoboMcpServer({
		cli: { ...cli, run },
		...(host && { cdDelivery }),
		clock: () => 200,
	});
	return { server, run, cdDelivery };
}

describe("CD delivery actions", () => {
	it("replays the recorded proposal and the denied approval", async () => {
		const { server, run, cdDelivery } = fixture();
		for (const { request, response } of [proposal, approval])
			expect(
				await server.callTool(request.tool, request.input, granted),
			).toMatchObject({ ...response.body, status: response.status });
		expect(cdDelivery).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				tenant: "acme",
				principal: granted.principal,
				request: {
					verb: "abort",
					id: "promo_0123456789abcdef01234567",
					reason: "Error rate doubled",
				},
			}),
		);
		expect(run).not.toHaveBeenCalled();
		expect(server.getAuditEvents().map((e) => e.data.effect)).toEqual([
			"allow",
			"deny",
		]);
	});

	it.each<[string[], object]>([
		[
			["promote", "origin", "ci", "--pipeline", "web", "--node", "prod"],
			{ verb: "promote-origin", origin: "ci", pipeline: "web", node: "prod" },
		],
		[
			["reject", "promo_1", "--reason", "no"],
			{ verb: "reject", id: "promo_1", reason: "no" },
		],
		[
			["verify", "rerun", "ver-1", "--reason", "r", "--idempotency-key", "k"],
			{
				verb: "retry-verification",
				id: "ver-1",
				reason: "r",
				idempotencyKey: "k",
			},
		],
		[
			["rollback", "--camp", "east/prod", "--reason", "r", "--to", "set-1"],
			{ verb: "rollback", campId: "east/prod", reason: "r", toSetId: "set-1" },
		],
	])("reads %j as one typed request", async (args, request) => {
		const { server, cdDelivery } = fixture(async (context) => ({
			ok: true,
			receipt: { ...receipt, verb: context.request.verb },
		}));
		expect(await server.callTool("cd", { args }, granted)).toMatchObject({
			ok: true,
		});
		expect(cdDelivery.mock.calls[0]?.[0].request).toEqual(request);
	});

	it("denies malformed requests before the host sees them", async () => {
		const { server, run, cdDelivery } = fixture();
		const id = "promo_1";
		const inputs: ToolCallInput[] = [
			{ ...abort, camp: "prod" },
			{ ...abort, cwd: "/tmp" },
			{ args: ["abort", id] },
			{ args: ["abort", id, "--reason", " "] },
			{ args: ["abort", id, "--reason", "a", "--reason", "b"] },
			{ args: ["abort", id, "--reason", "a", "--id", "promo_2"] },
			{ args: ["abort", id, "--reason", "a", "--yard", "other.ts"] },
			{ args: ["abort", "--reason", "a"] },
			{ args: ["abort", id, "--reason"] },
			{ args: ["rollback", "--reason", "a"] },
			{ args: ["promote", "origin", "ci", "--pipeline", "web"] },
			{ args: ["promote", "sha256:0", "--camp", "prod"] },
			{ args: ["verify", "stop", "ver-1", "--reason", "a"] },
		];
		for (const input of inputs)
			expect(await server.callTool("cd", input, granted)).toMatchObject({
				ok: false,
				code: "MCP_SCOPE_DENIED",
			});
		expect(cdDelivery).not.toHaveBeenCalled();
		expect(run).not.toHaveBeenCalled();
	});

	it("needs the tool grant and a grant for the same action", async () => {
		const { server, cdDelivery } = fixture();
		for (const auth of [
			caller(cdDeliveryCapability("checkout", "abort")),
			caller(capabilityForTool("cd")),
			caller(
				capabilityForTool("cd"),
				cdDeliveryCapability("checkout", "reject"),
			),
			caller(
				capabilityForTool("cd"),
				cdAgentCapability("checkout", "prod", "propose"),
			),
			{ ...granted, principal: { kind: "system", id: "host" } },
		])
			expect(await server.callTool("cd", abort, auth)).toMatchObject({
				ok: false,
				code: "MCP_SCOPE_DENIED",
			});
		expect(cdDelivery).not.toHaveBeenCalled();
		expect(
			await fixture(undefined, false).server.callTool("cd", abort, granted),
		).toMatchObject({ ok: false, code: "MCP_SCOPE_DENIED" });
	});

	it("tells the host which apps the caller may act on", async () => {
		const seen: boolean[][] = [];
		const { server } = fixture(async ({ admitsApp, admitsEveryApp }) => {
			seen.push([admitsApp("checkout"), admitsApp("payments"), admitsEveryApp]);
			return undefined;
		});
		const every = caller(
			capabilityForTool("cd"),
			cdEveryDeliveryCapability("abort"),
		);
		for (const auth of [granted, every])
			expect(await server.callTool("cd", abort, auth)).toMatchObject({
				ok: false,
				code: "NOT_FOUND",
			});
		expect(seen).toEqual([
			[true, false, false],
			[true, true, true],
		]);
	});

	it("reports an applied action, a refusal, an invalid receipt, a failure and a cancellation", async () => {
		const cases: [CdDeliveryActor, string][] = [
			[
				async () => ({ ok: true, receipt: { ...receipt, status: "applied" } }),
				"APPLIED",
			],
			[
				async () => ({ ok: false, code: "promotion-camp-held", message: "m" }),
				"promotion-camp-held",
			],
			[
				async () => ({ ok: true, receipt: { ...receipt, verb: "rollback" } }),
				"UNAVAILABLE",
			],
			[
				async () => ({ ok: true, receipt: { ...receipt, id: "" } }),
				"UNAVAILABLE",
			],
			[
				async () => {
					throw new Error("synthetic-detail");
				},
				"UNAVAILABLE",
			],
		];
		for (const [actor, code] of cases) {
			const result = await fixture(actor).server.callTool("cd", abort, granted);
			expect(result.code).toBe(code);
			expect(JSON.stringify(result)).not.toContain("synthetic-detail");
		}
		const stopped = new AbortController();
		const { server } = fixture(() => {
			stopped.abort();
			return new Promise(() => {});
		});
		expect(
			await server.callTool("cd", abort, granted, { signal: stopped.signal }),
		).toMatchObject({ ok: false, code: "MCP_CANCELLED" });
	});
});
