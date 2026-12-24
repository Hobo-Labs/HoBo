import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
	type EngineBinding,
	type RecordMutation,
	requirePort,
	runSnapshotAndTail,
	scopeOf,
} from "../src/index.js";
import {
	copyOptions,
	erase,
	keyOf,
	order,
	REALIZATIONS,
	type Stage,
	stage,
} from "./support/stage.js";

function busy(staged: Stage, idOf: (write: number) => string) {
	const { source } = staged;
	const written = new Map<string, string>();
	let writes = 0;
	const verify = requirePort(source, "verify");
	const loaded: EngineBinding = {
		...source,
		verify: {
			async digest(request) {
				if (!(await source.fence?.heldToken(request.scope))) {
					const id = idOf(writes);
					const total = String(1000 + writes);
					writes += 1;
					await source.records.write({
						dataset: "orders",
						mutations: [order(id, total)],
					});
					written.set(id, total);
				}
				return verify.digest(request);
			},
		},
	};
	return { staged: { ...staged, source: loaded }, written };
}

const flipped = { pauseAfter: "fence-and-flip" } as const;

describe("snapshot-and-tail verifies a source that never stops taking writes", () => {
	for (const realization of REALIZATIONS) {
		test(`${realization}: writes to different records settle, and authority moves with every one of them`, async () => {
			const { staged, written } = busy(
				await stage(realization, { rows: 40 }),
				(write) => `w-${write}`,
			);
			const result = await runSnapshotAndTail(copyOptions(staged, {}, flipped));
			assert.equal(result.phase, "fence-and-flip", result.reason);
			assert.ok(written.size > 1);
			for (const [id, total] of written) {
				const record = await staged.target.records.read({
					dataset: "orders",
					tenant: "",
					key: keyOf(id),
				});
				assert.equal(record?.total, total, id);
			}
			assert.equal(
				result.state.checkpoints.verify?.unsettledBuckets,
				undefined,
			);
		});

		test(`${realization}: a record that changes on every reading is left to the comparison under the fence`, async () => {
			const { staged } = busy(await stage(realization), () => "o-1");
			const result = await runSnapshotAndTail(copyOptions(staged, {}, flipped));
			assert.equal(result.phase, "fence-and-flip", result.reason);
			assert.equal(result.state.checkpoints.verify?.unsettledBuckets, 1);
		});

		test(`${realization}: records that come and go between two readings are not a difference`, async () => {
			const staged = await stage(realization, { rows: 40 });
			const verify = requirePort(staged.source, "verify");
			let readings = 0;
			const change = (mutation: RecordMutation) =>
				staged.source.records.write({
					dataset: "orders",
					mutations: [mutation],
				});
			await change(order("brief-0", "1"));
			const churned: Stage = {
				...staged,
				source: {
					...staged.source,
					verify: {
						async digest(request) {
							if (await staged.source.fence?.heldToken(request.scope))
								return verify.digest(request);
							await change(erase(`brief-${readings}`));
							const digest = await verify.digest(request);
							readings += 1;
							await change(order(`brief-${readings}`, "1"));
							return digest;
						},
					},
				},
			};
			const result = await runSnapshotAndTail(
				copyOptions(churned, {}, flipped),
			);
			assert.equal(result.phase, "fence-and-flip", result.reason);
			assert.ok(readings > 1);
		});

		test(`${realization}: a quiet record that differs holds the run before the source is fenced`, async () => {
			const { staged } = busy(
				await stage(realization, { rows: 40 }),
				(write) => `w-${write}`,
			);
			const result = await runSnapshotAndTail(
				copyOptions(
					staged,
					{},
					{
						...flipped,
						afterPhase: async (phase) => {
							if (phase !== "converge") return;
							await staged.target.records.write({
								dataset: "orders",
								mutations: [order("o-3", "999999")],
							});
						},
					},
				),
			);
			assert.equal(result.status, "held");
			assert.equal(result.phase, "converge");
			assert.match(result.reason ?? "", /digests did not agree/u);
			assert.equal(
				await staged.source.fence?.heldToken(scopeOf("orders")),
				undefined,
			);
		});

		test(`${realization}: a difference only the fence could see blocks writes once, not on every resume`, async () => {
			const { staged } = busy(await stage(realization), () => "o-1");
			let raised = 0;
			const fence = requirePort(staged.source, "fence");
			const counted: Stage = {
				...staged,
				source: {
					...staged.source,
					fence: {
						...fence,
						raise: (request) => {
							raised += 1;
							return fence.raise(request);
						},
					},
				},
			};
			const stray = {
				...flipped,
				afterPhase: async (phase: string) => {
					if (phase !== "shift-reads") return;
					await staged.target.records.write({
						dataset: "orders",
						mutations: [order("stray", "1")],
					});
				},
			};
			const failed = await runSnapshotAndTail(copyOptions(counted, {}, stray));
			assert.equal(failed.state.heldAt, "shift-reads", failed.reason);
			assert.equal(raised, 1);
			for (let resume = 0; resume < 3; resume += 1) {
				const held = await runSnapshotAndTail(
					copyOptions(counted, {}, flipped),
				);
				assert.match(held.reason ?? "", /was not fenced again/u);
			}
			assert.equal(raised, 1);
			assert.equal(await fence.heldToken(scopeOf("orders")), undefined);
		});
	}
});
