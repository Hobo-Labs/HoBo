import { readFileSync } from "node:fs";
import { parsePactDocument, verifyPact } from "@hobo/testing-contract-harness";
import { expect, it } from "vitest";
import { DaprLeaseConflictError } from "../src/actor-host.js";
import { createDaprRuntimeHost, parseDaprRuntimeConfig } from "../src/index.js";

const pact = parsePactDocument(
	JSON.parse(
		readFileSync(
			new URL("../contracts/runtime-dapr-boundary.pact.json", import.meta.url),
			"utf8",
		),
	),
);

it("the real Dapr runtime host answers every recorded interaction", async () => {
	const { actors } = createDaprRuntimeHost({
		tenantId: "acme",
		campId: "prod",
		env: {},
	});
	const report = await verifyPact(pact, {
		name: "RuntimeDaprBoundary",
		async handle({ method, path, body }) {
			switch (`${method} ${path}`) {
				case "POST /runtime-host/ensure": {
					const { host } = createDaprRuntimeHost({
						config: parseDaprRuntimeConfig(body),
						env: {},
					});
					return {
						status: 200,
						body: await host.ensure({ hoboHome: "", env: {} }),
					};
				}
				case "POST /actors/acquire": {
					const { key, holderId } = body as { key: string; holderId: string };
					try {
						const lease = actors.acquire(key, { holderId });
						return {
							status: 200,
							body: { ...lease, fenceToken: lease.fenceToken.toString() },
						};
					} catch (cause) {
						if (!(cause instanceof DaprLeaseConflictError)) throw cause;
						return { status: 409, body: { name: cause.name } };
					}
				}
				default:
					throw new Error(`no route for ${method} ${path}`);
			}
		},
	});
	expect(report.failures).toEqual([]);
});
