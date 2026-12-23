import { type ActorRequirements, parseActorRequirements } from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	type ResolveActorPlacementInput,
	resolveActorPlacement,
} from "../src/placement.js";
import type { ActorHost } from "../src/ports.js";
import { createWorkflowEngine, defineWorkflow } from "../src/workflow.js";
import { workflowName } from "../src/workflow-identity.js";

const SERIAL: ActorRequirements = parseActorRequirements({
	concurrency: "serial",
	commit: "before-ack",
	inbox: "none",
	placement: { movableWithinFleet: false, regionPinned: false },
	websocketHibernation: "none",
	tenantIsolation: "trusted",
});
const DURABLE_INBOX: ActorRequirements = {
	...SERIAL,
	inbox: "durable-at-least-once-deduplicated",
};

function recordingHost() {
	const signals: string[] = [];
	const host: ActorHost = {
		acquire: (key, { holderId }) => ({
			key,
			holderId,
			fenceToken: 1n,
			expiresAt: "2026-12-23T00:00:00.000Z",
			release() {},
		}),
		state: (key, { initialState }) => ({
			append(lease, event) {
				signals.push(`${key}:${event.type}`);
				return {
					streamId: key,
					seq: signals.length,
					fenceToken: lease.fenceToken,
				};
			},
			read: () => ({ streamId: key, seq: signals.length, state: initialState }),
		}),
	};
	return { host, signals };
}

const native = recordingHost();
const dapr = recordingHost();
const rivet = recordingHost();
const hosts = {
	nativeHost: native.host,
	daprHost: { ...dapr.host, placementMode: "dapr" as const },
	rivetHost: { ...rivet.host, placementMode: "rivet" as const },
};
const place = (input: Partial<ResolveActorPlacementInput> = {}) =>
	resolveActorPlacement({ actorRequirements: SERIAL, ...hosts, ...input });

describe("resolveActorPlacement", () => {
	it.each<
		[string, Partial<ResolveActorPlacementInput>, string, string, ActorHost]
	>([
		["native by default", {}, "native", "default", native.host],
		[
			"native for an unrelated Camp requirement",
			{ campRuntimeRequirements: ["postgres", "daprless"] },
			"native",
			"default",
			native.host,
		],
		[
			"an explicit pin",
			{ explicit: "dapr" },
			"dapr",
			"explicit",
			hosts.daprHost,
		],
		[
			"an explicit pin over the Camp",
			{ explicit: "native", campRuntimeRequirements: ["rivet"] },
			"native",
			"explicit",
			native.host,
		],
		[
			"a bare Camp requirement",
			{ campRuntimeRequirements: ["dapr"] },
			"dapr",
			"camp-runtime",
			hosts.daprHost,
		],
		[
			"a prefixed Camp requirement",
			{ campRuntimeRequirements: ["runtime-rivet"] },
			"rivet",
			"camp-runtime",
			hosts.rivetHost,
		],
		[
			"a versioned Camp requirement",
			{ campRuntimeRequirements: ["dapr:v1.13"] },
			"dapr",
			"camp-runtime",
			hosts.daprHost,
		],
		[
			"rivet before dapr in any order",
			{ campRuntimeRequirements: ["dapr", "rivet"] },
			"rivet",
			"camp-runtime",
			hosts.rivetHost,
		],
	])("selects %s", (_name, input, mode, source, host) => {
		const resolved = place(input);
		expect(resolved).toMatchObject({ mode, source });
		expect(resolved.host).toBe(host);
	});

	it.each([
		{ explicit: "dapr" },
		{ explicit: "rivet" },
		{ campRuntimeRequirements: ["dapr"] },
		{ campRuntimeRequirements: ["rivet"] },
	])("refuses %j without that host instead of using native", (input) => {
		expect(() =>
			place({ ...input, daprHost: undefined, rivetHost: undefined }),
		).toThrow(/requires a (dapr|rivet)-backed ActorHost/u);
	});

	it("refuses a host in another family's slot", () => {
		const input = { explicit: "rivet", actorRequirements: SERIAL, ...hosts };
		Reflect.set(input, "rivetHost", hosts.daprHost);
		expect(() => resolveActorPlacement(input)).toThrow(
			/requires a rivet-backed ActorHost/u,
		);
	});

	it.each([
		{ explicit: "celld" },
		{ campRuntimeRequirements: ["dapr", "rivet", "celld:v2"] },
	])("refuses celld for %j because it has no adapter", (input) => {
		expect(() => place(input)).toThrow(/no celld ActorHost adapter exists/u);
	});

	it.each(["kubernetes", 7])("refuses the unknown mode %j", (explicit) => {
		expect(() => place({ explicit })).toThrow();
	});

	it("holds each family to its own evidence", () => {
		for (const explicit of ["native", "dapr"])
			expect(() =>
				place({ explicit, actorRequirements: DURABLE_INBOX }),
			).toThrow(`'${explicit}' rejected requirements: INBOX`);
		expect(
			place({ explicit: "rivet", actorRequirements: DURABLE_INBOX }).host,
		).toBe(hosts.rivetHost);
	});
});

describe("workflow engine actor placement", () => {
	it.each<[string, Partial<ActorRequirements>, RegExp]>([
		[
			"a requirement the host misses",
			{ tenantIsolation: "hostile" },
			/'rivet' rejected requirements: ISOLATION/u,
		],
		[
			"an inbox, which signals bypass",
			{ inbox: "durable-at-least-once-deduplicated" },
			/cannot provide inbox 'durable-at-least-once-deduplicated'/u,
		],
	])("refuses to start with %s", (_name, requirement, message) => {
		expect(() =>
			createWorkflowEngine({
				actors: {
					...hosts,
					explicit: "rivet",
					actorRequirements: { ...SERIAL, ...requirement },
				},
			}),
		).toThrow(message);
	});

	it("signals actors on the placed host", async () => {
		const engine = createWorkflowEngine({
			actors: {
				...hosts,
				campRuntimeRequirements: ["rivet"],
				actorRequirements: SERIAL,
			},
		});
		const run = await engine.start(
			defineWorkflow({
				name: workflowName("notify"),
				capabilities: ["actor"],
				run: (ctx) =>
					ctx
						.actor({ typeName: "Cart", key: "1" })
						.signal({ type: "item.Added" }),
			}),
			null,
		);
		expect(run).toMatchObject({ status: "completed", result: 1 });
		expect(rivet.signals).toEqual(["Cart/1:item.Added"]);
		expect(native.signals).toEqual([]);
	});
});
