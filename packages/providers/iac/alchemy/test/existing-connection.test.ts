import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { existingConnection } from "../src/existing-connection.js";
import { createAlchemyTestHarness } from "../src/test-harness/index.js";

describe("existing connection resource", () => {
	it("checks the external binding and only records whether it is reachable", async () => {
		let checks = 0;
		const owner = existingConnection(
			"Owner.ExistingConnection",
			Effect.sync(() => {
				checks += 1;
			}),
		);
		const harness = createAlchemyTestHarness({ providers: owner.providers() });
		await harness.withProviderSession(async (session) => {
			const deployed = await session.deploy(
				"attached",
				Effect.gen(function* () {
					const { primary } = yield* owner.mapping.build({
						declaration: { name: "connection" },
					});
					return { reachable: primary.reachable };
				}),
			);
			expect(deployed.outputs).toEqual({ reachable: true });
			await deployed.destroy();
		});
		expect(checks).toBeGreaterThan(0);
	});
	it("reports an unreachable provider without including the underlying error", async () => {
		const owner = existingConnection(
			"Owner.UnavailableConnection",
			Effect.fail(new Error("private upstream detail")),
		);
		const harness = createAlchemyTestHarness({ providers: owner.providers() });
		await expect(
			harness.withProviderSession(async (session) => {
				await session.deploy(
					"missing",
					Effect.gen(function* () {
						const { primary } = yield* owner.mapping.build({
							declaration: { name: "connection" },
						});
						return { reachable: primary.reachable };
					}),
				);
			}),
		).rejects.toThrow(/connection could not be verified/i);
	});
});
