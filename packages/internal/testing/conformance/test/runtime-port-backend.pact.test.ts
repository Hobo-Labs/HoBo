import { readFileSync } from "node:fs";
import type { ActorLease, EventStore, FoldEvent, Queue } from "@hobo/core";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { expect, it } from "vitest";
import { RUNTIME_PORT_CHECKS } from "../src/suites/runtime-port/checks.js";

const pact = parsePactDocument(
	JSON.parse(
		readFileSync(
			new URL(
				"../contracts/pacts/conformance-runtime-port-backend.pact.json",
				import.meta.url,
			),
			"utf8",
		),
	),
);

function recordedBackend() {
	const recorded = pact.interactions.values();
	const sent: object[] = [];
	const exchange = <Body extends object>(route: string, body: Body) => {
		sent.push({ method: "POST", path: `/runtime/${route}`, body });
		const response = recorded.next().value?.response;
		if (response?.status !== 200)
			throw new Error(`${route} refused with ${response?.status}`);
		return response.body;
	};
	const backend = {
		eventStore: {
			append: async (
				...[streamId, events, options]: Parameters<EventStore["append"]>
			) => exchange("eventstore/append", { streamId, events, options }),
			async *read(streamId: string) {
				const { events } = exchange("eventstore/read", { streamId }) as {
					events: object[];
				};
				yield* events;
			},
		},
		queue: {
			enqueue: async (
				...[queueName, body, options]: Parameters<Queue["enqueue"]>
			) => exchange("queue/enqueue", { queueName, body, options }),
		},
		actorHost: {
			acquire(key: string, { holderId }: { holderId: string }) {
				const { fenceToken } = exchange("actorhost/acquire", {
					key,
					holderId,
				}) as { fenceToken: string };
				return {
					fenceToken: BigInt(fenceToken),
					release: () => exchange("actorhost/release", { key, fenceToken }),
				};
			},
			state<S>(
				key: string,
				{
					initialState,
					fold,
				}: { initialState: S; fold: (state: S, event: FoldEvent) => S },
			) {
				return {
					append: ({ fenceToken }: ActorLease, event: FoldEvent) =>
						exchange("actorhost/append", {
							key,
							fenceToken: fenceToken.toString(),
							event,
						}),
					read() {
						const { events } = exchange("actorhost/read", { key }) as {
							events: FoldEvent[];
						};
						return { state: events.reduce(fold, initialState) };
					},
				};
			},
		},
	};
	return { backend, sent };
}

it("the runtime-port checks send the recorded calls and accept the recorded answers", async () => {
	const { backend, sent } = recordedBackend();
	const verdicts: Record<string, boolean> = {};
	for (const { checkId, run } of RUNTIME_PORT_CHECKS) {
		if (!/seq-conditional|queue\.|actorHost\./u.test(checkId)) continue;
		verdicts[checkId] = await run(backend as never);
	}
	expect(verdicts).toEqual({
		"eventStore.local.seq-conditional-append": true,
		"queue.local.idempotency-key-dedup": true,
		"actorHost.local.stale-fence-rejected": true,
	});
	expect(sent).toEqual(pact.interactions.map(({ request }) => request));
});
