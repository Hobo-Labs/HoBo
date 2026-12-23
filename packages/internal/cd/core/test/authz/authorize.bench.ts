import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPermissiveDefaultPack } from "@hobo/contracts";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterAll, beforeAll, describe, test } from "vitest";
import { createCdAuthorizer } from "../../src/authz/authorizer.js";
import { AUTHZ_DECIDED_EVENT, AUTHZ_STREAMS } from "../../src/authz/events.js";
import { clock, context, OPERATOR, T0, TENANT } from "./memory-store.js";

const SAMPLES = 2_000;
const WARMUP = 200;
const RESOURCE_KIND = "cd.build";

describe("CD authorization latency on the durable SQLite store", () => {
	const time = clock();
	const ctx = context(time.now);
	let dir = "";
	let store: ReturnType<typeof createRuntimeLocalEventStore>;
	let authz: ReturnType<typeof createCdAuthorizer>;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "hobo-authz-bench-"));
		store = createRuntimeLocalEventStore({ dataDir: dir });
		authz = createCdAuthorizer({
			store,
			tenant: TENANT,
			now: time.now,
			policyPack: createPermissiveDefaultPack(),
		});
	});
	afterAll(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	async function decide(buildId: string) {
		const outcome = await authz.authorize("promote", { buildId }, ctx);
		if (!outcome.ok) throw new Error(outcome.reasons[0]?.code);
	}

	async function seed(prefix: string, decisions: number) {
		await decide(`${prefix}-template`);
		const [template] = await authz.decisions({
			kind: RESOURCE_KIND,
			id: `${prefix}-template`,
		});
		if (!template) throw new Error("the template decision was not recorded");
		for (let build = 0; build < SAMPLES + WARMUP; build += 1)
			await store.append(
				AUTHZ_STREAMS.resource(RESOURCE_KIND, `${prefix}-${build}`),
				Array.from({ length: decisions }, () => ({
					type: AUTHZ_DECIDED_EVENT,
					data: { ...template },
				})),
				{ expectedSeq: 0, actor: OPERATOR, tenant: TENANT },
			);
	}

	for (const prior of [0, 50])
		test(`promote of a Build with ${prior} recorded decisions`, async ({
			bench,
		}) => {
			const prefix = `prior-${prior}`;
			if (prior > 0) await seed(prefix, prior);
			let build = 0;
			await bench(`authorize, ${prior} prior decisions`, async () => {
				if (build === SAMPLES + WARMUP)
					throw new Error("the bench outran its seeded builds");
				time.set(T0 + build);
				await decide(`${prefix}-${build}`);
				build += 1;
			}).run({
				iterations: SAMPLES,
				time: 0,
				warmupIterations: WARMUP,
				warmupTime: 0,
			});
		}, 120_000);
});
