import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
	ClosedOverlayScopeError,
	createScopedOverlay,
	environmentOverlay,
	type OverlayScope,
	type OverlayTarget,
	propertyOverlay,
} from "../src/scoped-overlay.js";

const CHECK = { seed: 1235, numRuns: 1_000 };
const KEYS = ["a", "b", "c"] as const;

type Key = (typeof KEYS)[number];
type Values = Record<Key, number | undefined>;

interface Model {
	readonly baseline: ReadonlyMap<Key, number>;
	readonly scopes: Array<{ readonly values: Map<Key, number>; open: boolean }>;
}

interface Real {
	readonly state: Map<Key, number>;
	readonly scopes: OverlayScope<Values>[];
	readonly overlay: ReturnType<
		typeof createScopedOverlay<Values, number | undefined>
	>;
}

function expected(model: Model, key: Key): number | undefined {
	for (let index = model.scopes.length - 1; index >= 0; index -= 1) {
		const scope = model.scopes[index];
		if (scope?.open && scope.values.has(key)) return scope.values.get(key);
	}
	return model.baseline.get(key);
}

function assertVisible(model: Model, real: Real): void {
	for (const key of KEYS)
		expect(real.state.get(key)).toBe(expected(model, key));
}

class Open implements fc.Command<Model, Real> {
	constructor(readonly values: ReadonlyMap<Key, number>) {}
	check(): boolean {
		return true;
	}
	run(model: Model, real: Real): void {
		model.scopes.push({ values: new Map(this.values), open: true });
		real.scopes.push(real.overlay.open(Object.fromEntries(this.values)));
		assertVisible(model, real);
	}
	toString(): string {
		return `open(${JSON.stringify(Object.fromEntries(this.values))})`;
	}
}

class SetValue implements fc.Command<Model, Real> {
	constructor(
		readonly scope: number,
		readonly key: Key,
		readonly value: number,
	) {}
	check(model: Readonly<Model>): boolean {
		return model.scopes.length > 0;
	}
	run(model: Model, real: Real): void {
		const index = this.scope % model.scopes.length;
		const scope = model.scopes[index];
		const handle = real.scopes[index];
		if (scope === undefined || handle === undefined)
			throw new Error("no scope");
		if (!scope.open) {
			expect(() => handle.set(this.key, this.value)).toThrow(
				ClosedOverlayScopeError,
			);
		} else {
			scope.values.set(this.key, this.value);
			handle.set(this.key, this.value);
		}
		assertVisible(model, real);
	}
	toString(): string {
		return `set(#${this.scope}, ${this.key}, ${this.value})`;
	}
}

class Close implements fc.Command<Model, Real> {
	constructor(readonly scope: number) {}
	check(model: Readonly<Model>): boolean {
		return model.scopes.length > 0;
	}
	run(model: Model, real: Real): void {
		const index = this.scope % model.scopes.length;
		const scope = model.scopes[index];
		if (scope === undefined) throw new Error("no scope");
		scope.open = false;
		real.scopes[index]?.close();
		assertVisible(model, real);
	}
	toString(): string {
		return `close(#${this.scope})`;
	}
}

const key = fc.constantFrom(...KEYS);
const value = fc.integer({ min: 0, max: 3 });
const commands = fc.commands(
	[
		fc
			.uniqueArray(fc.tuple(key, value), {
				maxLength: KEYS.length,
				selector: ([name]) => name,
			})
			.map((entries) => new Open(new Map(entries))),
		fc
			.tuple(fc.nat(7), key, value)
			.map(([scope, name, next]) => new SetValue(scope, name, next)),
		fc.nat(7).map((scope) => new Close(scope)),
	],
	{ maxCommands: 40 },
);
const baseline = fc
	.uniqueArray(fc.tuple(key, fc.integer({ min: 10, max: 12 })), {
		maxLength: KEYS.length,
		selector: ([name]) => name,
	})
	.map((entries) => new Map(entries));

function recordTarget(
	state: Map<Key, number>,
): OverlayTarget<Values, number | undefined> {
	const write = (name: Key, next: number | undefined): void => {
		if (next === undefined) state.delete(name);
		else state.set(name, next);
	};
	return { capture: (name) => state.get(name), restore: write, write };
}

describe("createScopedOverlay", () => {
	it("shows the latest open overlay's value, or the baseline, after any open, set and close order", () => {
		fc.assert(
			fc.property(baseline, commands, (initial, program) => {
				const state = new Map(initial);
				const model: Model = { baseline: new Map(initial), scopes: [] };
				const real: Real = {
					state,
					scopes: [],
					overlay: createScopedOverlay(recordTarget(state)),
				};
				fc.modelRun(() => ({ model, real }), program);
				for (const handle of real.scopes) handle.close();
				expect(state).toEqual(initial);
			}),
			CHECK,
		);
	});
});

interface ProbeOwner {
	probe?: string;
}

describe("shared overlays", () => {
	const KEY = "HOBO_SCOPED_OVERLAY_PROBE";
	afterEach(() => {
		expect(process.env[KEY]).toBeUndefined();
	});

	it("restores process.env when overlapping scopes close out of order", () => {
		const first = environmentOverlay().open({ [KEY]: "first" });
		const second = environmentOverlay().open({ [KEY]: "second" });
		first.close();
		expect(process.env[KEY]).toBe("second");
		second.close();
	});

	it("restores a property's own descriptor when overlapping scopes close out of order", () => {
		const owner: ProbeOwner = {};
		const first = propertyOverlay(owner).open({ probe: "first" });
		const second = propertyOverlay(owner).open({ probe: "second" });
		first.close();
		expect(owner.probe).toBe("second");
		second.close();
		expect(Object.hasOwn(owner, "probe")).toBe(false);
	});
});
