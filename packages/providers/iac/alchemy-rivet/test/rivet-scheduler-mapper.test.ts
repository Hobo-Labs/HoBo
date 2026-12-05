import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { describeRivetPrimitiveSupport } from "@hobo/iac-alchemy/rivet";
import { createRivetSchedulerActor } from "@hobo/runtime-rivet";
import * as Provider from "alchemy/Provider";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import {
	bindRivetSchedulerSource,
	createRivetSchedulerMapper,
	type RivetSchedulerSource,
} from "../src/rivet-scheduler-mapper.js";

const digest = `sha256:${"a".repeat(64)}`;
function fixture() {
	const binding = createRivetSchedulerActor({
		actorName: "scheduler",
		semanticDigest: digest,
		maxSchedules: 4,
		maxInFlight: 2,
		authorize: () => true,
		verifyFire: () => true,
		onFire: () => {},
	});
	const registry = setup({
		use: { scheduler: binding.actor },
		noWelcome: true,
	});
	const source: RivetSchedulerSource = {
		main: "/src/scheduler-main.ts",
		resourceName: "scheduler",
		bindleName: "shop",
		sourceDigest: digest,
		sourceFence: {
			sourceDigest: digest,
			environmentDigest: digest,
			proofRef: "host:scheduler",
			verify: () => true,
		},
		poolDigest: `sha256:${"b".repeat(64)}`,
		isolationDigest: `sha256:${"c".repeat(64)}`,
		poolHost: {
			deployExternal: () => Effect.void,
			deployCrate: () => Effect.void,
		},
		registry,
		binding,
		verifySource: (claim) =>
			claim.binding === binding && claim.registry === registry,
	};
	return { binding, source };
}
it("maps the verified scheduler actor to an Alchemy Rivet durable object", async () => {
	const { source } = fixture();
	const mapper = createRivetSchedulerMapper(source);
	const [support] = describeRivetPrimitiveSupport(
		[{ factory: "schedule", allowVerbs: [] }],
		{ schedule: mapper },
	);
	expect(support?.reason).toContain("five seconds");
	const providers = Layer.effect(
		Providers,
		Provider.collection([DurableObjectResource]),
	).pipe(
		Layer.provide(
			Provider.succeed(DurableObjectResource, {
				reconcile: () =>
					Effect.succeed({
						name: "scheduler",
						pool: "pool",
						endpoint: "https://rivet.test",
						namespace: "test",
						token: undefined,
					}),
				delete: () => Effect.void,
			}),
		),
	);
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(
			bindle("shop", (b) => ({ scheduler: b.schedule() })),
			{ schedule: mapper },
			{ assessRequirements: () => ({ status: "supported" }) },
		).pipe(
			Effect.provideService(StackContext, {
				name: "Shop",
				stage: "test",
				resources: {},
				bindings: {},
				actions: {},
			}),
			Effect.provide(providers),
		),
	);
	expect(mapped.resources).toHaveLength(1);
	expect(mapped.resources[0]?.Type).toBe("Rivet.DurableObject");
	expect(mapped.primary.scheduler).toBe(mapped.resources[0]);
});
it("rejects substituted bindings, source drift and unsupported graph dependencies", () => {
	const { binding, source } = fixture();
	expect(() =>
		bindRivetSchedulerSource({ ...source, binding: { ...binding } }),
	).toThrow();
	expect(() =>
		bindRivetSchedulerSource({
			...source,
			sourceFence: {
				...source.sourceFence,
				environmentDigest: `sha256:${"f".repeat(64)}`,
			},
		}),
	).toThrow();
	expect(() =>
		bindRivetSchedulerSource({ ...source, verifySource: () => false }),
	).toThrow();
	const mapper = createRivetSchedulerMapper(source);
	const declaration = {
		kind: "schedule",
		name: "scheduler",
		stableId: "schedule:scheduler",
		declaredAllow: [],
		dependsOn: [],
		annotations: [],
	};
	const validate = mapper.validate;
	if (!validate) throw new Error("missing mapper validation");
	expect(() =>
		validate({
			bindleName: "shop",
			declaration: { ...declaration, dependsOn: ["queue"] },
			requirements: {},
			entrypoint: undefined,
			dependencyDeclarations: {},
		}),
	).toThrow("PRIMITIVE_UNSUPPORTED");
});
