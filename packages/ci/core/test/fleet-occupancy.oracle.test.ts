import { create } from "@bufbuild/protobuf";
import { FleetCapacitySchema } from "@hobo/fleet-core";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import {
	AccountSchema,
	LeaseSchema,
	OfferSchema,
} from "../src/_generated/ci_pb.js";
import { runnerProvidersFromAccount } from "../src/runner-routing/index.js";

const histories = fc.record({
	isolated: fc.boolean(),
	total: fc.integer({ min: 0, max: 5 }),
	free: fc.integer({ min: 0, max: 7 }),
	healthy: fc.integer({ min: 0, max: 2 }),
	ceiling: fc.integer({ min: 0, max: 5 }),
	held: fc.integer({ min: 0, max: 5 }),
	completed: fc.integer({ min: 0, max: 2 }),
	breaker: fc.boolean(),
});
type History = typeof histories extends fc.Arbitrary<infer H> ? H : never;
const base: History = {
	isolated: true,
	total: 4,
	free: 1,
	healthy: 1,
	ceiling: 2,
	held: 1,
	completed: 1,
	breaker: false,
};
const law = "fleet-occupancy-evidence";
oracleProperty({
	id: law,
	owns: [
		"src/runner-routing/offers.ts#runnerProvidersFromAccount",
		"src/runner-routing/offers.ts#hoboFromFleet",
	],
	law: {
		statement:
			"A box uses observed fleet slots, capped by its offer, and is healthy only when the fleet and circuit breaker are healthy. Held payer leases cannot be hidden by an optimistic fleet snapshot; non-box occupancy counts held leases, not completed work.",
		authority:
			"packages/ci/core/test/runner-routing-offers.test.ts, fleet capacity and payer lease occupancy; apps/site/src/pages/ci/fleet-balancing.md, placement eligibility",
		limits:
			"One connected offer with an exact payer and bounded nonnegative capacity and lease counts.",
	},
	histories: {
		arbitrary: histories,
		runs: 45,
		fixedSeeds: [10173],
		states: [
			"fleet full",
			"fleet unhealthy",
			"lease dominates",
			"external leases",
		],
		constructed: [
			{
				name: "observed fleet usage",
				enters: ["fleet full"],
				build: () => base,
			},
			{
				name: "unhealthy fleet",
				enters: ["fleet unhealthy"],
				build: () => ({ ...base, healthy: 0 }),
			},
			{
				name: "held leases exceed observed usage",
				enters: ["lease dominates"],
				build: () => ({ ...base, held: 5 }),
			},
			{
				name: "external held leases",
				enters: ["external leases"],
				build: () => ({ ...base, isolated: false }),
			},
		],
	},
	model(h) {
		return {
			activeJobs: h.isolated ? Math.max(0, h.total - h.free, h.held) : h.held,
			concurrency: h.isolated ? Math.min(h.ceiling, h.total) : h.ceiling,
			healthy: !h.breaker && (!h.isolated || h.healthy > 0),
		};
	},
	reached(h) {
		const states: string[] = [];
		if (h.isolated && h.total - h.free > h.held) states.push("fleet full");
		if (h.isolated && h.healthy === 0) states.push("fleet unhealthy");
		if (h.isolated && h.held > Math.max(0, h.total - h.free))
			states.push("lease dominates");
		if (!h.isolated && h.held > 0) states.push("external leases");
		return states;
	},
	driver(h, observe) {
		const provider = h.isolated ? "hobo-box-worker" : "github";
		const offer = create(OfferSchema, {
			id: "member",
			provider,
			providerAccountId: "payer",
			backend: h.isolated ? "isolated-container" : "gh-actions",
			runsOn: h.isolated ? "hobo-isolated-worker" : "ubuntu-24.04",
			concurrency: h.ceiling,
			enabled: true,
			bridgeAcknowledged: true,
		});
		const account = create(AccountSchema, { id: "account", offers: [offer] });
		const leases = [
			...Array(h.held).fill("running"),
			...Array(h.completed).fill("completed"),
		].map((state) =>
			create(LeaseSchema, {
				accountId: "account",
				provider,
				providerAccountId: "payer",
				state,
			}),
		);
		const member = runnerProvidersFromAccount(account, leases, {
			poolLabel: "hobo",
			unhealthyOfferIds: h.breaker ? new Set(["member"]) : new Set(),
			hoboCapacity: create(FleetCapacitySchema, {
				totalSlots: h.total,
				freeSlots: h.free,
				healthy: h.healthy,
			}),
		})[0];
		observe(
			"occupancy",
			member && {
				activeJobs: member.activeJobs,
				concurrency: member.concurrency,
				healthy: member.healthy,
			},
		);
	},
	check: (_h, trace, expected) =>
		differs("occupancy", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "ignore observed fleet load",
			law,
			history: { constructed: "observed fleet usage" },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { activeJobs: 1, concurrency: 2, healthy: true },
				})),
		},
	],
});
