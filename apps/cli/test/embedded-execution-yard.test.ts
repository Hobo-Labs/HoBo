import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadBindleDefinition } from "@hobo/commands";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vitest";
import { embeddedExecutionYard } from "../src/embedded-execution-yard.js";
import {
	readLocalDeployment,
	stopLocalDeploymentLease,
} from "../src/local-deployment.js";
import { temporaryHelloBindle } from "./helpers/temporary-hello-bindle.js";

it("applies and destroys the embedded Yard's broker-approved local service", async () => {
	const projectDir = await temporaryHelloBindle(
		fileURLToPath(new URL("../../../examples/hello-bindle", import.meta.url)),
	);
	const hoboHome = await mkdtemp(join(tmpdir(), "hobo-native-yard-"));
	try {
		vi.stubEnv("ALCHEMY_HOME", join(hoboHome, "alchemy"));
		const yard = embeddedExecutionYard("local", "local", projectDir, hoboHome);
		const definition = await loadBindleDefinition(projectDir);
		if (!definition) throw new Error("Missing test Bindle");
		const stack = Stack(
			"EmbeddedBindle",
			{ providers: yard.providers(), state: inMemoryState() },
			Effect.gen(function* () {
				const deployment = yield* mapBindleToAlchemy(
					definition,
					yard.mappings,
					{ assessRequirements: () => ({ status: "supported" }) },
				);
				return { resourceCount: deployment.resources.length };
			}),
		);
		const apply = (operation: "deploy" | "destroy") =>
			Effect.runPromise(
				Effect.gen(function* () {
					const plan = yield* Alchemist.plan({
						stack,
						operation,
						stage: "test",
					});
					return yield* Alchemist.apply(plan);
				}).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
			);
		const deployed = await apply("deploy");
		const receipt = await readLocalDeployment(projectDir);
		expect(deployed?.resourceCount).toBe(1);
		if (!receipt) throw new Error("Missing local deployment receipt");
		expect((await fetch(receipt.primaryUrl)).ok).toBe(true);
		await stopLocalDeploymentLease(projectDir, "different-lease");
		expect((await readLocalDeployment(projectDir))?.leaseId).toBe(
			receipt.leaseId,
		);
		await apply("destroy");
		await expect
			.poll(async () => Boolean(await readLocalDeployment(projectDir)))
			.toBe(false);
	} finally {
		vi.unstubAllEnvs();
		const current = await readLocalDeployment(projectDir);
		if (current) await stopLocalDeploymentLease(projectDir, current.leaseId);
		await rm(projectDir, { recursive: true, force: true });
		await rm(hoboHome, { recursive: true, force: true });
	}
}, 120_000);
