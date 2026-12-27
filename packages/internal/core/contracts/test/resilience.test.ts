import type { JsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import type { EffectSpec } from "../src/effects.js";
import {
	applyResilienceProfile,
	computeDelay,
	createResilienceProfile,
	type DeterministicRetryStrategy,
	inspectResilienceFromFacts,
	parseResilienceProfile,
	RESILIENCE_PROFILE_SCHEMA_VERSION,
	RESILIENCE_STRATEGY_KINDS,
	type ResilienceFact,
	ResilienceValidationError,
	validateResilienceAgainstEffects,
} from "../src/resilience.js";

const RETRY = {
	kind: "retry",
	seed: "seed-1",
	maxAttempts: 3,
	baseDelayMs: 10,
	maxDelayMs: 100,
	retryOn: "transient-only",
};

const NOW = () => "2026-08-08T00:00:00.000Z";

function codeOf(thunk: () => void): string {
	try {
		thunk();
	} catch (error) {
		expect(error).toBeInstanceOf(ResilienceValidationError);
		return (error as ResilienceValidationError).code;
	}
	return expect.unreachable("expected a ResilienceValidationError") as never;
}

describe("parseResilienceProfile", () => {
	it("parses a minimal profile and stamps the schema version", () => {
		const profile = parseResilienceProfile({ id: "p", strategies: [RETRY] });
		expect(profile.schemaVersion).toBe(RESILIENCE_PROFILE_SCHEMA_VERSION);
		expect(profile.id).toBe("p");
		expect(profile.strategies).toHaveLength(1);
	});

	it("freezes the profile, its strategies and each strategy", () => {
		const profile = parseResilienceProfile({ id: "p", strategies: [RETRY] });
		expect(Object.isFrozen(profile)).toBe(true);
		expect(Object.isFrozen(profile.strategies)).toBe(true);
		expect(Object.isFrozen(profile.strategies[0])).toBe(true);
	});

	it("refuses undefined and null distinctly from a bad object", () => {
		expect(codeOf(() => parseResilienceProfile(undefined))).toBe(
			"missing-profile",
		);
		expect(codeOf(() => parseResilienceProfile(null))).toBe("missing-profile");
		expect(codeOf(() => parseResilienceProfile(7))).toBe("expected-object");
		expect(codeOf(() => parseResilienceProfile([]))).toBe("expected-object");
	});

	it("refuses a missing, empty or whitespace-only id", () => {
		expect(codeOf(() => parseResilienceProfile({ strategies: [RETRY] }))).toBe(
			"expected-string",
		);
		expect(
			codeOf(() => parseResilienceProfile({ id: "  ", strategies: [RETRY] })),
		).toBe("expected-string");
	});

	it("requires at least one strategy", () => {
		expect(codeOf(() => parseResilienceProfile({ id: "p" }))).toBe(
			"strategies-required",
		);
		expect(
			codeOf(() => parseResilienceProfile({ id: "p", strategies: [] })),
		).toBe("strategies-required");
		expect(
			codeOf(() => parseResilienceProfile({ id: "p", strategies: {} })),
		).toBe("strategies-required");
	});

	it("parses every declared strategy kind", () => {
		const profile = parseResilienceProfile({
			id: "p",
			strategies: [
				RETRY,
				{
					kind: "circuitBreaker",
					failureThreshold: 5,
					resetTimeoutMs: 0,
					halfOpenMaxCalls: 1,
				},
				{ kind: "timeout", deadlineMs: 1000 },
				{ kind: "bulkhead", maxConcurrent: 2, maxQueue: 0 },
				{ kind: "fallback", fallbackRef: "cache" },
				{ kind: "hedging", delayMs: 0, maxHedges: 2 },
			],
		});
		expect(profile.strategies.map((s) => s.kind)).toEqual([
			...RESILIENCE_STRATEGY_KINDS,
		]);
	});

	it("forces retryOn to transient-only whatever the input says", () => {
		const profile = parseResilienceProfile({
			id: "p",
			strategies: [{ ...RETRY, retryOn: "all" }],
		});
		expect((profile.strategies[0] as DeterministicRetryStrategy).retryOn).toBe(
			"transient-only",
		);
	});

	it("refuses an unknown strategy kind, naming it", () => {
		expect(
			codeOf(() =>
				parseResilienceProfile({
					id: "p",
					strategies: [{ kind: "bulkheadd" }],
				}),
			),
		).toBe("unknown-strategy");
	});

	it("refuses a non-object or unnamed strategy", () => {
		expect(
			codeOf(() => parseResilienceProfile({ id: "p", strategies: [null] })),
		).toBe("expected-object");
		expect(
			codeOf(() => parseResilienceProfile({ id: "p", strategies: [{}] })),
		).toBe("expected-string");
	});

	it("distinguishes positive from non-negative fields", () => {
		expect(
			parseResilienceProfile({
				id: "p",
				strategies: [{ ...RETRY, baseDelayMs: 0, maxDelayMs: 0 }],
			}).strategies,
		).toHaveLength(1);
		expect(
			codeOf(() =>
				parseResilienceProfile({
					id: "p",
					strategies: [{ ...RETRY, maxAttempts: 0 }],
				}),
			),
		).toBe("expected-positive-int");
		expect(
			codeOf(() =>
				parseResilienceProfile({
					id: "p",
					strategies: [{ ...RETRY, baseDelayMs: -1 }],
				}),
			),
		).toBe("expected-nonneg-int");
	});

	it("refuses fractional and unsafe integers in every numeric field", () => {
		for (const bad of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
			expect(
				codeOf(() =>
					parseResilienceProfile({
						id: "p",
						strategies: [{ ...RETRY, maxAttempts: bad }],
					}),
				),
			).toBe("expected-positive-int");
			expect(
				codeOf(() =>
					parseResilienceProfile({
						id: "p",
						strategies: [{ ...RETRY, baseDelayMs: bad }],
					}),
				),
			).toBe("expected-nonneg-int");
		}
	});

	it("refuses each per-kind required field", () => {
		const bad: Array<[JsonObject, string]> = [
			[
				{ kind: "circuitBreaker", resetTimeoutMs: 0, halfOpenMaxCalls: 1 },
				"expected-positive-int",
			],
			[{ kind: "timeout" }, "expected-positive-int"],
			[{ kind: "bulkhead", maxConcurrent: 1 }, "expected-nonneg-int"],
			[{ kind: "fallback" }, "expected-string"],
			[{ kind: "hedging", delayMs: 0 }, "expected-positive-int"],
		];
		for (const [strategy, code] of bad) {
			expect(
				codeOf(() =>
					parseResilienceProfile({ id: "p", strategies: [strategy] }),
				),
			).toBe(code);
		}
	});
});

describe("neverRetry parsing", () => {
	it("defaults to all three classes when omitted", () => {
		expect(
			parseResilienceProfile({ id: "p", strategies: [RETRY] }).neverRetry,
		).toEqual(["policy.Decided", "terminal", "cancellation"]);
	});

	it("re-adds every default class the author left out", () => {
		const profile = parseResilienceProfile({
			id: "p",
			strategies: [RETRY],
			neverRetry: ["terminal"],
		});
		expect(profile.neverRetry).toContain("policy.Decided");
		expect(profile.neverRetry).toContain("cancellation");
		expect(profile.neverRetry).toContain("terminal");
	});

	it("preserves the author's ordering ahead of the re-added defaults", () => {
		const profile = parseResilienceProfile({
			id: "p",
			strategies: [RETRY],
			neverRetry: ["cancellation"],
		});
		expect(profile.neverRetry[0]).toBe("cancellation");
	});

	it("does not duplicate a class the author already listed", () => {
		const profile = parseResilienceProfile({
			id: "p",
			strategies: [RETRY],
			neverRetry: ["policy.Decided", "terminal", "cancellation"],
		});
		expect(profile.neverRetry).toHaveLength(3);
	});

	it("refuses a non-array and an unrecognised entry", () => {
		expect(
			codeOf(() =>
				parseResilienceProfile({
					id: "p",
					strategies: [RETRY],
					neverRetry: "terminal",
				}),
			),
		).toBe("never-retry-array");
		expect(
			codeOf(() =>
				parseResilienceProfile({
					id: "p",
					strategies: [RETRY],
					neverRetry: ["deadline"],
				}),
			),
		).toBe("never-retry-value");
		expect(
			codeOf(() =>
				parseResilienceProfile({
					id: "p",
					strategies: [RETRY],
					neverRetry: [7],
				}),
			),
		).toBe("never-retry-value");
	});

	it("accepts an explicit empty list and fills it with the defaults", () => {
		const profile = parseResilienceProfile({
			id: "p",
			strategies: [RETRY],
			neverRetry: [],
		});
		expect(profile.neverRetry).toHaveLength(3);
	});
});

describe("createResilienceProfile", () => {
	it("builds a usable default with no arguments", () => {
		const profile = createResilienceProfile();
		expect(profile.id).toBe("default-resilience");
		expect(profile.strategies[0]?.kind).toBe("retry");
		expect(profile.neverRetry).toHaveLength(3);
	});

	it("honours each override independently", () => {
		expect(createResilienceProfile({ id: "custom" }).id).toBe("custom");
		expect(
			createResilienceProfile({
				strategies: [{ kind: "timeout", deadlineMs: 5 }],
			}).strategies[0]?.kind,
		).toBe("timeout");
	});

	it("still enforces never-retry through the parse path", () => {
		expect(
			createResilienceProfile({ neverRetry: ["terminal"] }).neverRetry,
		).toHaveLength(3);
	});

	it("refuses an invalid override rather than falling back to the default", () => {
		expect(codeOf(() => createResilienceProfile({ id: "  " }))).toBe(
			"expected-string",
		);
	});
});

describe("validateResilienceAgainstEffects", () => {
	const pure: EffectSpec = {
		schemaVersion: "hobo.effect-spec/v1",
		purity: "pure",
		capabilities: [],
		domains: [],
	};
	const networked: EffectSpec = {
		schemaVersion: "hobo.effect-spec/v1",
		purity: "varies",
		capabilities: [],
		domains: ["network"],
	};

	it("allows retry and timeout on a pure contract", () => {
		expect(() =>
			validateResilienceAgainstEffects(
				parseResilienceProfile({
					id: "p",
					strategies: [RETRY, { kind: "timeout", deadlineMs: 5 }],
				}),
				pure,
			),
		).not.toThrow();
	});

	it("refuses circuitBreaker and hedging without network effects", () => {
		for (const strategy of [
			{
				kind: "circuitBreaker",
				failureThreshold: 1,
				resetTimeoutMs: 0,
				halfOpenMaxCalls: 1,
			},
			{ kind: "hedging", delayMs: 0, maxHedges: 1 },
		]) {
			expect(
				codeOf(() =>
					validateResilienceAgainstEffects(
						parseResilienceProfile({ id: "p", strategies: [strategy] }),
						pure,
					),
				),
			).toBe("resilience-requires-effects");
		}
	});

	it("allows circuitBreaker once the contract declares network effects", () => {
		expect(() =>
			validateResilienceAgainstEffects(
				parseResilienceProfile({
					id: "p",
					strategies: [
						{
							kind: "circuitBreaker",
							failureThreshold: 1,
							resetTimeoutMs: 0,
							halfOpenMaxCalls: 1,
						},
					],
				}),
				networked,
			),
		).not.toThrow();
	});
});

describe("computeDelay", () => {
	const parsedRetry = parseResilienceProfile({ id: "p", strategies: [RETRY] });
	const retry = parsedRetry.strategies[0] as DeterministicRetryStrategy;

	it("is a pure function of seed and attempt", () => {
		expect(computeDelay(retry, 1)).toBe(computeDelay(retry, 1));
		expect(computeDelay(retry, 2)).toBe(computeDelay(retry, 2));
	});

	it("changes with the seed", () => {
		const parsedOther = parseResilienceProfile({
			id: "p",
			strategies: [{ ...RETRY, seed: "seed-2" }],
		});
		const other = parsedOther.strategies[0] as DeterministicRetryStrategy;
		expect(computeDelay(retry, 1)).not.toBe(computeDelay(other, 1));
	});

	it("never exceeds maxDelayMs, even at a high attempt number", () => {
		for (const attempt of [1, 5, 20, 60]) {
			expect(computeDelay(retry, attempt)).toBeLessThanOrEqual(
				retry.maxDelayMs,
			);
		}
	});

	it("stays finite when the exponent overflows to Infinity", () => {
		expect(Number.isFinite(computeDelay(retry, 5000))).toBe(true);
		expect(computeDelay(retry, 5000)).toBe(retry.maxDelayMs);
	});

	it("tolerates a zero base delay", () => {
		const parsedZeroBase = parseResilienceProfile({
			id: "p",
			strategies: [{ ...RETRY, baseDelayMs: 0 }],
		});
		const zeroBase = parsedZeroBase.strategies[0] as DeterministicRetryStrategy;
		const delay = computeDelay(zeroBase, 3);
		expect(Number.isNaN(delay)).toBe(false);
		expect(delay).toBe(0);
	});

	it("is non-negative for every attempt", () => {
		for (let attempt = 1; attempt <= 32; attempt++) {
			expect(computeDelay(retry, attempt)).toBeGreaterThanOrEqual(0);
		}
	});
});

describe("applyResilienceProfile", () => {
	const profile = parseResilienceProfile({ id: "p", strategies: [RETRY] });

	it("returns the value and emits no facts on first success", () => {
		return applyResilienceProfile({
			profile,
			now: NOW,
			op: () => "ok",
		}).then((result) => {
			expect(result.ok).toBe(true);
			expect(result.value).toBe("ok");
			expect(result.attempts).toBe(1);
			expect(result.facts).toEqual([]);
		});
	});

	it("awaits an async operation", async () => {
		const result = await applyResilienceProfile({
			profile,
			now: NOW,
			op: async () => {
				await Promise.resolve();
				return 42;
			},
		});
		expect(result.value).toBe(42);
	});

	it("passes the attempt number to the operation", async () => {
		const seen: number[] = [];
		await applyResilienceProfile({
			profile,
			now: NOW,
			op: (attempt) => {
				seen.push(attempt);
				if (attempt < 3) throw { failureClass: "transient", message: "again" };
				return "ok";
			},
		});
		expect(seen).toEqual([1, 2, 3]);
	});

	it("retries a transient failure up to maxAttempts then terminates", async () => {
		const result = await applyResilienceProfile({
			profile,
			now: NOW,
			op: () => {
				throw { failureClass: "transient", message: "flaky" };
			},
		});
		expect(result.ok).toBe(false);
		expect(result.attempts).toBe(3);
		expect(result.failureClass).toBe("transient");
		expect(
			result.facts.filter((f) => f.type === "resilience.Attempt"),
		).toHaveLength(3);
		expect(result.facts.at(-1)?.type).toBe("resilience.Terminal");
		const terminal = result.facts.at(-1);
		expect(terminal?.type).toBe("resilience.Terminal");
		if (terminal?.type === "resilience.Terminal") {
			expect(terminal.reason).toBe("flaky");
		}
	});

	it("records the deterministic delay only on facts that were actually retried", async () => {
		const result = await applyResilienceProfile({
			profile,
			now: NOW,
			op: () => {
				throw { failureClass: "transient", message: "flaky" };
			},
		});
		const attempts = result.facts.filter(
			(f): f is Extract<ResilienceFact, { type: "resilience.Attempt" }> =>
				f.type === "resilience.Attempt",
		);
		expect(attempts[0]?.delayMs).toBe(computeDelay(RETRY, 1));
		expect(attempts[1]?.delayMs).toBe(computeDelay(RETRY, 2));
		expect(attempts[2]?.delayMs).toBe(0);
		expect(attempts[2]?.retried).toBe(false);
	});

	for (const [label, thrown] of [
		["failureClass", { failureClass: "policy.Decided", message: "denied" }],
		["code", { code: "policy-denied", message: "denied" }],
		["name", { name: "PolicyDeniedError", message: "denied" }],
	] as const) {
		it(`never retries a policy deny identified by ${label}`, async () => {
			const result = await applyResilienceProfile({
				profile,
				now: NOW,
				op: () => {
					throw thrown;
				},
			});
			expect(result.attempts).toBe(1);
			expect(result.failureClass).toBe("policy.Decided");
			expect(result.ok).toBe(false);
		});
	}

	it("never retries a terminal or a cancellation", async () => {
		for (const thrown of [
			{ failureClass: "terminal", message: "gone" },
			{ code: "TERMINAL", message: "gone" },
			{ name: "TerminalError", message: "gone" },
			{ failureClass: "cancellation", message: "stopped" },
			{ code: "CANCELLED", message: "stopped" },
			{ name: "CancellationError", message: "stopped" },
		]) {
			const result = await applyResilienceProfile({
				profile,
				now: NOW,
				op: () => {
					throw thrown;
				},
			});
			expect(result.attempts).toBe(1);
		}
	});

	it("retries a deadline failure, which is not a never-retry class", async () => {
		let calls = 0;
		const result = await applyResilienceProfile({
			profile,
			now: NOW,
			op: () => {
				calls++;
				throw { code: "DEADLINE", message: "too slow" };
			},
		});
		expect(calls).toBe(3);
		expect(result.failureClass).toBe("deadline");
	});

	it("classifies an unrecognised error object as terminal, so it is not retried", async () => {
		let calls = 0;
		const result = await applyResilienceProfile({
			profile,
			now: NOW,
			op: () => {
				calls++;
				throw new Error("something unexpected");
			},
		});
		expect(calls).toBe(1);
		expect(result.failureClass).toBe("terminal");
		expect(result.facts.at(-1)).toMatchObject({
			reason: "something unexpected",
		});
	});

	it("classifies a thrown primitive as terminal and stringifies it", async () => {
		const result = await applyResilienceProfile({
			profile,
			now: NOW,
			op: () => {
				throw "boom";
			},
		});
		expect(result.failureClass).toBe("terminal");
		expect(result.facts.at(-1)).toMatchObject({ reason: "boom" });
		const nullish = await applyResilienceProfile({
			profile,
			now: NOW,
			op: () => {
				throw null;
			},
		});
		expect(nullish.failureClass).toBe("terminal");
		expect(nullish.facts.at(-1)).toMatchObject({ reason: "null" });
	});

	it("falls back to a class-appropriate message when the error has none", async () => {
		const result = await applyResilienceProfile({
			profile,
			now: NOW,
			op: () => {
				throw { failureClass: "policy.Decided" };
			},
		});
		expect(result.facts.at(-1)).toMatchObject({
			reason: "policy.Decided deny",
		});
	});

	it("attempts once when the profile carries no retry strategy", async () => {
		const noRetry = parseResilienceProfile({
			id: "p",
			strategies: [{ kind: "timeout", deadlineMs: 5 }],
		});
		const result = await applyResilienceProfile({
			profile: noRetry,
			now: NOW,
			op: () => {
				throw { failureClass: "transient", message: "flaky" };
			},
		});
		expect(result.attempts).toBe(1);
		expect(result.facts[0]).toMatchObject({ seed: "no-retry", retried: false });
	});

	it("attributes every fact to the profile and stamps the injected clock", async () => {
		const result = await applyResilienceProfile({
			profile,
			now: NOW,
			op: () => {
				throw { failureClass: "terminal", message: "x" };
			},
		});
		for (const fact of result.facts) {
			expect(fact.profileId).toBe("p");
			expect(fact.at).toBe("2026-08-08T00:00:00.000Z");
		}
	});

	it("defaults the clock to wall time when none is injected", async () => {
		const result = await applyResilienceProfile({
			profile,
			op: () => {
				throw { failureClass: "terminal", message: "x" };
			},
		});
		expect(Number.isNaN(Date.parse(result.facts[0]?.at ?? ""))).toBe(false);
	});

	it("succeeds on a later attempt without emitting a terminal fact", async () => {
		let calls = 0;
		const result = await applyResilienceProfile({
			profile,
			now: NOW,
			op: () => {
				calls++;
				if (calls < 2) throw { failureClass: "transient", message: "once" };
				return "recovered";
			},
		});
		expect(result.ok).toBe(true);
		expect(result.value).toBe("recovered");
		expect(result.facts).toHaveLength(1);
		expect(result.facts[0]).toMatchObject({ retried: true });
	});
});

describe("inspectResilienceFromFacts", () => {
	it("reports zero attempts for an empty stream", () => {
		expect(inspectResilienceFromFacts([])).toEqual({
			attempts: 0,
			terminal: undefined,
			retried: false,
		});
	});

	it("reconstructs the terminal state without re-running the operation", async () => {
		const result = await applyResilienceProfile({
			profile: parseResilienceProfile({ id: "p", strategies: [RETRY] }),
			now: NOW,
			op: () => {
				throw { failureClass: "transient", message: "flaky" };
			},
		});
		const inspected = inspectResilienceFromFacts(result.facts);
		expect(inspected.attempts).toBe(3);
		expect(inspected.retried).toBe(true);
		expect(inspected.terminal?.failureClass).toBe("transient");
		expect(inspected.terminal?.attempts).toBe(3);
	});

	it("reports retried false when nothing was retried", async () => {
		const result = await applyResilienceProfile({
			profile: parseResilienceProfile({ id: "p", strategies: [RETRY] }),
			now: NOW,
			op: () => {
				throw { failureClass: "policy.Decided", message: "denied" };
			},
		});
		const inspected = inspectResilienceFromFacts(result.facts);
		expect(inspected.retried).toBe(false);
		expect(inspected.attempts).toBe(1);
		expect(inspected.terminal?.failureClass).toBe("policy.Decided");
	});

	it("returns the first terminal fact when a stream carries several", () => {
		const facts: ResilienceFact[] = [
			{
				type: "resilience.Terminal",
				profileId: "p",
				failureClass: "terminal",
				attempts: 1,
				reason: "first",
				at: NOW(),
			},
			{
				type: "resilience.Terminal",
				profileId: "p",
				failureClass: "transient",
				attempts: 3,
				reason: "second",
				at: NOW(),
			},
		];
		expect(inspectResilienceFromFacts(facts).terminal?.reason).toBe("first");
	});
});
