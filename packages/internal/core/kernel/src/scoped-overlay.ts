export type OverlayValues<T> = { readonly [K in keyof T]?: T[K] };

export interface OverlayTarget<T, Baseline> {
	capture(key: keyof T): Baseline;
	restore(key: keyof T, baseline: Baseline): void;
	write<K extends keyof T>(key: K, value: T[K]): void;
}

export interface OverlayScope<T> {
	set<K extends keyof T>(key: K, value: T[K]): void;
	close(): void;
}

export interface ScopedOverlay<T> {
	open(values: OverlayValues<T>): OverlayScope<T>;
}

export class ClosedOverlayScopeError extends Error {
	constructor(key: PropertyKey) {
		super(`cannot set '${String(key)}' on a closed overlay scope`);
		this.name = "ClosedOverlayScopeError";
	}
}

interface Layer<T> {
	readonly values: Map<keyof T, T[keyof T]>;
}

export function createScopedOverlay<T, Baseline>(
	target: OverlayTarget<T, Baseline>,
): ScopedOverlay<T> {
	const baselines = new Map<keyof T, Baseline>();
	const layers: Layer<T>[] = [];

	function apply(key: keyof T): void {
		for (let index = layers.length - 1; index >= 0; index -= 1) {
			const values = layers[index]?.values;
			if (values?.has(key)) {
				target.write(key, values.get(key) as T[typeof key]);
				return;
			}
		}
		if (!baselines.has(key)) return;
		target.restore(key, baselines.get(key) as Baseline);
		baselines.delete(key);
	}

	function remember(key: keyof T): void {
		if (!baselines.has(key)) baselines.set(key, target.capture(key));
	}

	return {
		open(values) {
			const layer: Layer<T> = { values: new Map() };
			const keys = Object.keys(values) as (keyof T)[];
			for (const key of keys) {
				remember(key);
				layer.values.set(key, values[key] as T[keyof T]);
			}
			layers.push(layer);
			for (const key of keys) apply(key);
			let open = true;
			return {
				set(key, value) {
					if (!open) throw new ClosedOverlayScopeError(key);
					remember(key);
					layer.values.set(key, value);
					apply(key);
				},
				close() {
					if (!open) return;
					open = false;
					layers.splice(layers.indexOf(layer), 1);
					for (const key of layer.values.keys()) apply(key);
				},
			};
		},
	};
}

export type EnvironmentValues = Record<string, string | undefined>;

const environmentTarget: OverlayTarget<EnvironmentValues, string | undefined> =
	{
		capture: (key) => process.env[key],
		restore: (key, baseline) => {
			if (baseline === undefined) delete process.env[key];
			else process.env[key] = baseline;
		},
		write: (key, value) => {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		},
	};

function propertyTarget<T extends object>(
	owner: T,
): OverlayTarget<T, PropertyDescriptor | undefined> {
	return {
		capture: (key) => Object.getOwnPropertyDescriptor(owner, key),
		restore: (key, baseline) => {
			if (baseline === undefined) Reflect.deleteProperty(owner, key);
			else Object.defineProperty(owner, key, baseline);
		},
		write: (key, value) => {
			const current = Object.getOwnPropertyDescriptor(owner, key);
			Object.defineProperty(owner, key, {
				configurable: true,
				enumerable: current?.enumerable ?? true,
				writable: true,
				value,
			});
		},
	};
}

interface OverlayRegistry {
	environment?: ScopedOverlay<EnvironmentValues>;
	readonly properties: WeakMap<object, ScopedOverlay<object>>;
}

const REGISTRY = Symbol.for("hobo.core.scoped-overlay");

function registry(): OverlayRegistry {
	const host = globalThis as typeof globalThis & {
		[REGISTRY]?: OverlayRegistry;
	};
	host[REGISTRY] ??= { properties: new WeakMap() };
	return host[REGISTRY];
}

export function environmentOverlay(): ScopedOverlay<EnvironmentValues> {
	const shared = registry();
	shared.environment ??= createScopedOverlay(environmentTarget);
	return shared.environment;
}

export function propertyOverlay<T extends object>(owner: T): ScopedOverlay<T> {
	const { properties } = registry();
	const known = properties.get(owner);
	if (known !== undefined) return known as ScopedOverlay<T>;
	const created = createScopedOverlay(propertyTarget(owner));
	properties.set(owner, created as ScopedOverlay<object>);
	return created;
}
