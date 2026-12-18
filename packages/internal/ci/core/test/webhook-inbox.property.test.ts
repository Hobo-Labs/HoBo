import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { githubCiProviders } from "../../../providers/ci/gh-actions/src/provider-contracts.js";
import { SqliteCiStore } from "../src/sqlite-store.js";
import type { WebhookInput } from "../src/webhook-inbox.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const REDELIVERY_WINDOW_MS = 3 * DAY;
const START = Date.parse("2026-10-26T12:00:00Z");
const IDS = ["d1", "d2", "d3", "d4"] as const;
const ALIASES = ["a1", "a2"] as const;
const BODY_REPLAY_WINDOW_MS = DAY;
const STAMP_SKEWS = [-365 * DAY, -8 * DAY, 0, 8 * DAY, 365 * DAY] as const;
const TICKS = [HOUR, 12 * HOUR, DAY, 3 * DAY, 8 * DAY] as const;

type Id = (typeof IDS)[number];
type Alias = (typeof ALIASES)[number];
type DeliveryId = Id | Alias;

interface Inbox {
	now: number;
	readonly firstSeen: Map<Id, number>;
	readonly bodySeen: Map<Id, number>;
	readonly aliased: Map<Alias, Id>;
	readonly pending: Set<DeliveryId>;
	readonly processed: Map<DeliveryId, number>;
}

interface Real {
	readonly store: SqliteCiStore;
}

function delivery(
	id: DeliveryId,
	receivedMs: number,
	body: Id = id.startsWith("d") ? (id as Id) : "d1",
): WebhookInput {
	return {
		deliveryId: id,
		event: "workflow_job",
		installationId: 10,
		repositoryId: 101,
		rawBody: new TextEncoder().encode(`{"id":"${body}"}`),
		receivedAt: new Date(receivedMs).toISOString(),
	};
}

class Tick implements fc.AsyncCommand<Inbox, Real> {
	constructor(readonly ms: number) {}
	check() {
		return true;
	}
	async run(inbox: Inbox) {
		inbox.now += this.ms;
		vi.setSystemTime(inbox.now);
	}
	toString() {
		return `tick(${this.ms / HOUR}h)`;
	}
}

class Deliver implements fc.AsyncCommand<Inbox, Real> {
	constructor(
		readonly id: Id,
		readonly skew: number,
	) {}
	check(inbox: Readonly<Inbox>) {
		const first = inbox.firstSeen.get(this.id);
		return first === undefined || inbox.now - first <= REDELIVERY_WINDOW_MS;
	}
	async run(inbox: Inbox, real: Real) {
		const seen = inbox.firstSeen.has(this.id);
		const result = await real.store.acceptWebhook(
			delivery(this.id, inbox.now + this.skew),
		);
		expect(result).toEqual({ duplicate: seen });
		if (seen) return;
		inbox.firstSeen.set(this.id, inbox.now);
		inbox.bodySeen.set(this.id, inbox.now);
		inbox.pending.add(this.id);
	}
	toString() {
		return `deliver(${this.id}, ${this.skew / DAY}d)`;
	}
}

class Replay implements fc.AsyncCommand<Inbox, Real> {
	constructor(
		readonly alias: Alias,
		readonly source: Id,
		readonly skew: number,
	) {}
	check(inbox: Readonly<Inbox>) {
		const earlier = inbox.aliased.get(this.alias);
		return (
			inbox.bodySeen.has(this.source) &&
			(earlier === undefined || earlier === this.source)
		);
	}
	async run(inbox: Inbox, real: Real) {
		const result = await real.store.acceptWebhook(
			delivery(this.alias, inbox.now + this.skew, this.source),
		);
		const bodySeen = inbox.bodySeen.get(this.source) ?? 0;
		if (
			inbox.aliased.has(this.alias) ||
			inbox.now - bodySeen < BODY_REPLAY_WINDOW_MS
		)
			expect(result).toEqual({ duplicate: true });
		if (result.duplicate) return;
		inbox.aliased.set(this.alias, this.source);
		inbox.bodySeen.set(this.source, inbox.now);
		inbox.pending.add(this.alias);
	}
	toString() {
		return `replay(${this.alias} as ${this.source}, ${this.skew / DAY}d)`;
	}
}

class ProcessNext implements fc.AsyncCommand<Inbox, Real> {
	check(inbox: Readonly<Inbox>) {
		return inbox.pending.size > 0;
	}
	async run(inbox: Inbox, real: Real) {
		const claim = await real.store.claimWebhook(
			new Date(inbox.now).toISOString(),
			5000,
		);
		if (!claim) throw new Error("a pending delivery was not claimable");
		const id = [...IDS, ...ALIASES].find((known) => known === claim.deliveryId);
		if (!id) throw new Error(`unknown delivery ${claim.deliveryId}`);
		expect(inbox.pending.has(id)).toBe(true);
		expect(await real.store.ackWebhook(id, claim.token)).toBe(true);
		inbox.pending.delete(id);
		inbox.processed.set(id, (inbox.processed.get(id) ?? 0) + 1);
		expect(inbox.processed.get(id)).toBe(1);
	}
	toString() {
		return "process-next";
	}
}

const commands = fc.commands(
	[
		fc.constantFrom(...TICKS).map((ms) => new Tick(ms)),
		fc
			.tuple(fc.constantFrom(...IDS), fc.constantFrom(...STAMP_SKEWS))
			.map(([id, skew]) => new Deliver(id, skew)),
		fc
			.tuple(
				fc.constantFrom(...ALIASES),
				fc.constantFrom(...IDS),
				fc.constantFrom(...STAMP_SKEWS),
			)
			.map(([alias, source, skew]) => new Replay(alias, source, skew)),
		fc.constant(new ProcessNext()),
	],
	{ maxCommands: 40 },
);

describe("SqliteCiStore webhook inbox histories", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("processes each delivery id at most once under any receiver clock", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		await fc.assert(
			fc.asyncProperty(commands, async (history) => {
				vi.setSystemTime(START);
				const store = new SqliteCiStore(":memory:", {
					providers: githubCiProviders,
				});
				try {
					await fc.asyncModelRun(
						() => ({
							model: {
								now: START,
								firstSeen: new Map(),
								bodySeen: new Map(),
								aliased: new Map(),
								pending: new Set(),
								processed: new Map(),
							},
							real: { store },
						}),
						history,
					);
				} finally {
					store.close();
				}
			}),
			{ seed: 1222, numRuns: 200 },
		);
	});
});
