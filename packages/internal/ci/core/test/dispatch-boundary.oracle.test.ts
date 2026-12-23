import { create } from "@bufbuild/protobuf";
import {
	createDispatcherRegistry,
	decideDispatch,
} from "@hobo/economics-dispatcher";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import {
	OfferSchema,
	SandboxAllowanceSchema,
} from "../src/_generated/ci_pb.js";
import { ciRouteFromDecision } from "../src/route-decision.js";

const law = "dispatcher refusal and integrity";
const replyKinds = ["accepted", "refused", "foreign"] as const;
type History = {
	reply: (typeof replyKinds)[number];
	minutes: number;
	paid: number;
	free: number;
	nativeBound: boolean;
};

oracleProperty({
	id: "ci-dispatcher-response",
	owns: ["src/route-decision.ts#ciRouteFromDecision"],
	law: {
		statement:
			"CI returns only an offer from its approved shortlist. A dispatcher refusal leaves work unassigned, and a foreign winner raises an integration error.",
		authority:
			"packages/internal/ci/core/src/routing.ts and packages/internal/economics/dispatcher/contracts/pacts/dispatch_decision.pact.json",
		limits:
			"The real dispatcher decides from a registered provider, its ledger account and its hard budget. An exhausted budget refuses. This oracle checks the CI consumer of that result.",
	},
	histories: {
		arbitrary: fc.record({
			reply: fc.constantFrom(...replyKinds),
			minutes: fc.integer({ min: 1, max: 60 }),
			paid: fc.integer({ min: 0, max: 1000 }),
			free: fc.integer({ min: 0, max: 1 }),
			nativeBound: fc.boolean(),
		}),
		fixedSeeds: [4728],
		bases: 1,
		runs: 12,
		states: [...replyKinds],
		constructed: replyKinds.map((reply) => ({
			name: reply,
			enters: [reply],
			build: (h: History) => ({ ...h, reply }),
		})),
	},
	model: (h) =>
		h.reply === "foreign"
			? "dispatcher selected an unregistered offer"
			: h.reply === "refused"
				? "unassigned"
				: {
						sameOffer: true,
						sameEvent: true,
						minutes: h.minutes,
						paid: h.paid,
						free: h.free,
						allowance: h.free,
						nativeBound: h.nativeBound,
					},
	driver(h, observe) {
		const offer = create(OfferSchema, {
			id: "known",
			provider: "github",
			providerAccountId: "payer",
		});
		const providerId = h.reply === "foreign" ? "foreign" : offer.id;
		const decision = decideDispatch({
			registry: createDispatcherRegistry([{ providerId, category: "runner" }]),
			dispatchId: "ci",
			category: "runner",
			units: h.minutes,
			ledgerView: {
				view: "CreditLedgerView",
				seq: 7,
				accounts: [
					{
						providerId,
						dimension: "runner.minutes",
						listUnitCost: 1,
						budgetCap: 100,
						spendToDate: h.reply === "refused" ? 100 : 0,
					},
				],
			},
		});
		const allowance = create(SandboxAllowanceSchema, { creations: h.free });
		const quote = {
			offer,
			paid: h.paid,
			reservedFree: h.free,
			sandboxReservedAllowance: allowance,
		};
		try {
			const result = ciRouteFromDecision(
				decision,
				[quote],
				h.minutes,
				h.nativeBound,
			);
			observe(
				"selection",
				result
					? {
							sameOffer: result.offer === offer,
							sameEvent: result.decision === decision.dispatchEvent,
							minutes: result.minutes,
							paid: result.paidMicros,
							free: result.freeMinutes,
							allowance: result.sandboxReservedAllowance?.creations,
							nativeBound: result.requiresNativeBound,
						}
					: "unassigned",
			);
		} catch (error) {
			observe(
				"selection",
				error instanceof Error ? error.message : String(error),
			);
		}
	},
	reached: (h) => [h.reply],
	check: (_h, trace, expected) =>
		differs("selection", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "accept a foreign offer",
			law,
			history: { constructed: "foreign" },
			corrupt: (trace) =>
				trace.map((entry) => ({ ...entry, value: "foreign" })),
		},
	],
});
