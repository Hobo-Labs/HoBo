/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-object-parameters */
import { performance } from "node:perf_hooks";
import { types } from "node:util";
import { synchronousResult } from "./synchronous-result.js";

export interface AsyncComponentLifecycle {
	readonly available: () => boolean;
	readonly occupied: () => boolean;
	readonly fail: () => void;
	starting: boolean;
	unresolved: boolean;
	deadline: number;
}
export interface AsyncComponent<T, Imports> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (imports: Imports) => T | Promise<T>;
}
export interface AsyncComponentOptions<T, Imports, Host> {
	readonly component: AsyncComponent<T, Imports>;
	readonly verify: (
		component: AsyncComponent<T, Imports>,
		host: Host,
	) => boolean;
	readonly timeoutMs?: number;
}
export type AsyncComponentStart<T> =
	| { readonly status: "started"; readonly value: T }
	| { readonly status: "busy" | "unknown" };
const lifecycles = new WeakMap<object, AsyncComponentLifecycle>();
const apply = Reflect.apply;
const descriptor = Object.getOwnPropertyDescriptor;
const hasOwn = Object.hasOwn;
const now = performance.now.bind(performance);
const schedule = setTimeout;
const cancel = clearTimeout;
const startsWith = String.prototype.startsWith;
function own(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null || types.isProxy(value))
		return undefined;
	const field = descriptor(value, key);
	return field && hasOwn(field, "value") && field.enumerable
		? field.value
		: undefined;
}
export function registerAsyncComponentHost(
	host: object,
	lifecycle: AsyncComponentLifecycle,
): void {
	lifecycles.set(host, lifecycle);
}
export function aliasAsyncComponentHost(source: object, alias: object): void {
	const lifecycle = lifecycles.get(source);
	if (!lifecycle) throw new TypeError("async_component.invalid_host");
	lifecycles.set(alias, lifecycle);
}
export async function startAsyncComponent<T, Imports, Host extends object>(
	host: Host,
	options: AsyncComponentOptions<T, Imports, Host>,
	binding: {
		readonly interfaceName: string;
		readonly alias: string;
		readonly errorPrefix: string;
	},
): Promise<AsyncComponentStart<T>> {
	const prefix = binding.errorPrefix;
	const suspending =
		typeof WebAssembly === "undefined" || types.isProxy(WebAssembly)
			? undefined
			: descriptor(WebAssembly, "Suspending");
	const promising =
		typeof WebAssembly === "undefined" || types.isProxy(WebAssembly)
			? undefined
			: descriptor(WebAssembly, "promising");
	if (
		!suspending ||
		!hasOwn(suspending, "value") ||
		typeof suspending.value !== "function" ||
		types.isProxy(suspending.value) ||
		!promising ||
		!hasOwn(promising, "value") ||
		typeof promising.value !== "function" ||
		types.isProxy(promising.value)
	)
		throw new Error(`${prefix}.async_unavailable`);
	if (typeof host !== "object" || host === null || types.isProxy(host))
		throw new TypeError(`${prefix}.invalid_component`);
	const lifecycle = lifecycles.get(host);
	const component = own(options, "component");
	const verify = own(options, "verify");
	const timeout = own(options, "timeoutMs") ?? 30_000;
	const digest = own(component, "digest");
	const declared = own(component, "imports");
	const instantiate = own(component, "instantiate");
	if (
		!lifecycle ||
		typeof timeout !== "number" ||
		!Number.isSafeInteger(timeout) ||
		timeout < 1 ||
		timeout > 300_000 ||
		typeof digest !== "string" ||
		!/^sha256:[a-f0-9]{64}$/u.test(digest) ||
		typeof verify !== "function" ||
		types.isProxy(verify) ||
		typeof instantiate !== "function" ||
		types.isProxy(instantiate) ||
		types.isProxy(declared) ||
		!Array.isArray(declared)
	)
		throw new TypeError(`${prefix}.invalid_component`);
	const length = descriptor(declared, "length")?.value;
	if (
		!Number.isSafeInteger(length) ||
		length < 0 ||
		length > 64 ||
		Reflect.ownKeys(declared).length !== length + 1
	)
		throw new TypeError(`${prefix}.invalid_component`);
	const imports: string[] = [];
	let matching = 0;
	let exact = false;
	for (let index = 0; index < length; index++) {
		const item = own(declared, String(index));
		if (typeof item !== "string" || item.length === 0 || item.length > 256)
			throw new TypeError(`${prefix}.invalid_component`);
		for (let previous = 0; previous < imports.length; previous++)
			if (imports[previous] === item)
				throw new TypeError(`${prefix}.invalid_component`);
		Object.defineProperty(imports, String(index), {
			value: item,
			enumerable: true,
			configurable: true,
			writable: true,
		});
		if (
			item === binding.alias ||
			apply(startsWith, item, [`${binding.alias}@`])
		)
			matching++;
		if (item === binding.interfaceName) exact = true;
	}
	if (matching !== 1 || !exact)
		throw new Error(`${prefix}.async_interface_unverified`);
	const captured = Object.freeze({
		digest,
		imports: Object.freeze(imports),
		instantiate,
	}) as AsyncComponent<T, Imports>;
	let verified = false;
	try {
		verified =
			synchronousResult(apply(verify, undefined, [captured, host])) === true;
	} catch {}
	if (!verified) throw new Error(`${prefix}.async_component_unverified`);
	if (lifecycle.unresolved || !lifecycle.available())
		return { status: "unknown" };
	if (lifecycle.starting || lifecycle.occupied()) return { status: "busy" };
	lifecycle.starting = true;
	lifecycle.deadline = now() + timeout;
	const table = Object.freeze({
		[binding.interfaceName]: host,
		[binding.alias]: host,
	}) as Imports;
	const fail = () => {
		lifecycle.unresolved = true;
		lifecycle.fail();
	};
	let finished = false;
	let rejectTimeout: (error: Error) => void = () => {};
	const timedOut = new Promise<never>((_resolve, reject) => {
		rejectTimeout = reject;
	});
	let timer: ReturnType<typeof setTimeout>;
	try {
		timer = schedule(() => {
			if (finished) return;
			fail();
			rejectTimeout(new Error(`${prefix}.start_timeout`));
		}, timeout);
	} catch {
		void timedOut.catch(() => {});
		finished = true;
		fail();
		lifecycle.starting = false;
		return { status: "unknown" };
	}
	const work = Promise.resolve().then(async () => {
		if (!lifecycle.available() || now() >= lifecycle.deadline)
			throw new Error(`${prefix}.start_timeout`);
		const value = await captured.instantiate(table);
		if (
			!lifecycle.available() ||
			now() >= lifecycle.deadline ||
			lifecycle.occupied()
		)
			throw new Error(`${prefix}.start_unresolved`);
		return value;
	});
	try {
		const value = await Promise.race([work, timedOut]);
		if (!lifecycle.available() || now() >= lifecycle.deadline) {
			fail();
			return { status: "unknown" };
		}
		return { status: "started", value };
	} catch {
		fail();
		return { status: "unknown" };
	} finally {
		finished = true;
		lifecycle.starting = false;
		try {
			cancel(timer);
		} catch {}
	}
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-object-parameters */
