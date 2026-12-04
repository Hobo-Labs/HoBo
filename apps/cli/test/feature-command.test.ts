import { featureSpecsToStoreInputs, features } from "@hobo/bindles";
import { type CommandRunInput, parseArgv } from "@hobo/commands";
import {
	createHarness,
	createLocalFeatureClient,
	FeatureFlagStore,
} from "@hobo/identity-core";
import { createFlagEmulator, createTestHarness } from "@hobo/testing-core";
import { describe, expect, it } from "vitest";
import { createFeatureCommand } from "../src/feature-command.js";
import { isJsonBoolean, isJsonObject } from "../src/json.js";

function runInput(args: string[]): CommandRunInput {
	const parsed = parseArgv(["feature", ...args], { cwd: "/tmp" });
	return {
		verb: "feature",
		args: parsed.args,
		flags: parsed.flags,
		context: {
			cwd: parsed.cwd,
			projectDir: null,
			identity: null,
			clients: { readApi: "local", runtime: "local" },
		},
		emitProgress: () => {},
	};
}

describe("hobo feature (OpenFeature observe)", () => {
	it("honours the declared state and preserves it across a percent-only edit", async () => {
		const store = new FeatureFlagStore();
		const cmd = createFeatureCommand({ store });
		await cmd.run(runInput(["set", "checkout", "--state", "DISABLED"]));
		await cmd.run(runInput(["set", "checkout", "--percent", "60"]));
		expect(store.get("checkout")).toMatchObject({
			state: "DISABLED",
			percentage: 60,
		});
		expect(() => runInput(["set", "checkout", "--enabled", "false"])).toThrow(
			/Unknown option/u,
		);
		const invalid = await cmd.run(
			runInput(["set", "checkout", "--state", "typo"]),
		);
		expect(invalid.ok).toBe(false);
		expect(store.get("checkout")?.state).toBe("DISABLED");
	});
	it("runs the real feature command against the graph's swappable flag port", async () => {
		let writes = 0;
		const harness = createTestHarness({
			emulators: {
				flag: () => {
					const real = createFlagEmulator().port;
					return {
						fidelity: "mocked",
						port: {
							get rulesetSeq() {
								return real.rulesetSeq;
							},
							list: () => real.list(),
							get: (key) => real.get(key),
							define: (input) => {
								writes += 1;
								return real.define(input);
							},
							loadDefinitions: (inputs) => real.loadDefinitions(inputs),
							evaluateBoolean: (key, context, fallback) =>
								real.evaluateBoolean(key, context, fallback),
							evaluate: (key, context, fallback) =>
								real.evaluate(key, context, fallback),
							activateKillSwitch: (key, actor) =>
								real.activateKillSwitch(key, actor),
							clearKillSwitch: (key) => real.clearKillSwitch(key),
							archive: (key) => real.archive(key),
						},
					};
				},
			},
		});
		const bindle = {
			name: "features-test",
			resources: { flags: { kind: "flag" } },
		};
		const graph = await harness.deploy(bindle)();
		try {
			const store = graph.flag("flags");
			const cmd = createFeatureCommand({ store, env: {} });
			const set = await cmd.run(
				runInput(["set", "checkout", "--percent", "100"]),
			);
			expect(set.ok).toBe(true);
			expect(writes).toBe(1);
			expect(store.get("checkout")?.percentage).toBe(100);
			const result = await cmd.run(
				runInput(["eval", "checkout", "--subject", "alice"]),
			);
			expect(result.ok).toBe(true);
			expect(result.data?.value).toBe(true);
		} finally {
			await harness.destroy(bindle)();
		}
	});

	it("list / set / eval / kill against an injected store", async () => {
		const store = new FeatureFlagStore();
		const cmd = createFeatureCommand({ store, env: {} });

		const set = await cmd.run(runInput(["set", "checkout", "--percent", "40"]));
		expect(set.ok).toBe(true);
		expect(store.get("checkout")?.percentage).toBe(40);

		const list = await cmd.run(runInput(["list"]));
		expect(list.ok).toBe(true);
		expect(list.data?.openFeatureOnly).toBe(true);
		expect(
			Array.isArray(list.data?.flags) &&
				list.data.flags.some(
					(flag) => isJsonObject(flag) && flag.key === "checkout",
				),
		).toBe(true);

		const evald = await cmd.run(
			runInput([
				"eval",
				"checkout",
				"--tenant",
				"acme",
				"--subject",
				"user:alice",
			]),
		);
		expect(evald.ok).toBe(true);
		expect(evald.data?.provider).toBe("hobo-feature-flag");
		expect(isJsonBoolean(evald.data?.value)).toBe(true);

		const kill = await cmd.run(runInput(["kill", "checkout"]));
		expect(kill.ok).toBe(true);
		expect(store.get("checkout")?.killSwitch).toBe(true);
	});

	it("canary and experiment status are native subcommands", async () => {
		const store = new FeatureFlagStore();
		const cmd = createFeatureCommand({ store, env: {} });
		const canary = await cmd.run(runInput(["canary", "status"]));
		expect(canary.ok).toBe(true);
		expect(canary.code).toBe("HOBO_CANARY_STATUS");
		const exp = await cmd.run(runInput(["experiment", "status"]));
		expect(exp.ok).toBe(true);
		expect(exp.code).toBe("HOBO_EXPERIMENT_STATUS");
	});

	it("Bindle features → FeatureFlagStore → OpenFeature → progressive end-to-end", () => {
		const decl = features({
			checkout: {
				state: "ENABLED",
				percentage: 0,
				variants: { control: false, treatment: true },
				defaultVariant: "control",
			},
		});
		const store = new FeatureFlagStore({ sampleRate: 1 });
		store.loadDefinitions(featureSpecsToStoreInputs(decl));
		const client = createLocalFeatureClient(store, {
			userId: "user:e2e",
			tenant: "acme",
		});
		expect(client.getBooleanValue("checkout", false)).toBe(false);

		const harness = createHarness({ store });
		const run = harness.startProgressive({
			rollout: {
				name: "checkout-canary",
				flag: "checkout",
				stages: [{ percent: 100 }],
				traffic: "gateway-weighted",
				autoRollback: true,
			},
			experiment: {
				name: "checkout-exp",
				flag: "checkout",
				variants: ["control", "treatment"],
			},
		});
		expect(run.percent).toBe(100);
		expect(run.gatewayWeightPercent).toBe(100);
		expect(run.trafficSplit?.canary).toBe(100);
		const promoted = harness.advance(run.rolloutId);
		expect(promoted.status).toBe("promoted");
		expect(client.getBooleanValue("checkout", false)).toBe(true);
	});
});
