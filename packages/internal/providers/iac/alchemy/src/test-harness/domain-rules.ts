import { isDeepStrictEqual } from "node:util";
import type { Prediction, Transition } from "@alchemy.run/domain/Aggregate";
import * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

type Tagged = { readonly _tag: string };
type TraceInput = Tagged & { readonly aggregateId: string };
type TraceDefinition<
	S,
	C extends Tagged,
	E,
	R,
	I extends readonly { readonly Encoded: TraceInput }[],
> = {
	readonly initial: S;
	readonly events: readonly Schema.Top[];
	readonly state: Schema.Schema<S>;
	readonly commands: ReadonlyArray<
		Schema.Decoder<C> & { readonly tag: string }
	> &
		I;
	readonly invariants?: Readonly<Record<string, (state: S) => boolean>>;
	readonly transitions?: Readonly<
		Record<
			string,
			(step: Transition<S, C, E>) => boolean | Effect.Effect<boolean, never, R>
		>
	>;
};

export function verifyDomainTrace<
	S,
	C extends Tagged,
	E,
	R,
	I extends readonly { readonly Encoded: TraceInput }[],
>(
	definition: TraceDefinition<S, C, E, R, I>,
	predict: (
		before: S,
		command: C,
		options: { now: DateTime.Utc; version: number },
	) => Prediction<S, E, Tagged>,
	inputs: readonly [
		NoInfer<I[number]["Encoded"]>,
		...NoInfer<I[number]["Encoded"]>[],
	],
	alternatives: readonly NoInfer<I[number]["Encoded"]>[] = [],
) {
	const { invariants, transitions, commands } = definition;
	if (!transitions || !Object.keys(transitions).length)
		throw new Error("Missing transition rules");
	const rules = Object.entries(transitions);
	const isState = Schema.is(definition.state);
	function checkState(state: S, step: string) {
		if (!isState(state)) throw new Error(`${step} broke the state schema`);
		for (const [name, rule] of Object.entries(invariants ?? {})) {
			if (!rule(state)) throw new Error(`${step} broke invariant ${name}`);
		}
	}
	const isEvent = definition.events.map((schema) => Schema.is(schema));
	function decode(command: I[number]["Encoded"]): C {
		if (command.aggregateId !== inputs[0].aggregateId)
			throw new Error("Trace crosses aggregate instances");
		const schema = commands.find((item) => item.tag === command._tag);
		if (!schema) throw new Error(`Undeclared command ${command._tag}`);
		return Schema.decodeSync(schema)(command);
	}
	function advance(
		before: S,
		version: number,
		command: C,
		allowRejection: boolean,
	) {
		const result = predict(before, command, {
			now: DateTime.makeUnsafe(1000 + version),
			version,
		});
		if (result._tag === "Rejected" && allowRejection) return undefined;
		if (result._tag === "Rejected")
			throw new Error(`${command._tag} rejected with ${result.rejection._tag}`);
		if (result._tag !== "Accepted")
			throw new Error(`${command._tag} was ${result._tag}`);
		const { state: after, events } = result;
		checkState(after, command._tag);
		for (const event of events)
			if (!isEvent.some((matches) => matches(event)))
				throw new Error(`${command._tag} emitted an invalid event`);
		for (const [name, rule] of rules) {
			if (rule({ before, command, events, after }) !== true)
				throw new Error(`${command._tag} broke transition ${name}`);
		}
		return { state: after, version: version + events.length };
	}
	const initial = { state: definition.initial, version: 0 };
	checkState(initial.state, "Initial state");
	const trace = inputs.map(decode);
	let current = initial;
	for (const command of trace) {
		const next = advance(current.state, current.version, command, false);
		if (!next) throw new Error(`${command._tag} did not advance`);
		current = next;
	}
	if (process.env.HOBO_VERIFY_DOMAIN === "1") {
		const alphabet = [...trace, ...alternatives.map(decode)].filter(
			(value, index, all) =>
				all.findIndex((item) => isDeepStrictEqual(item, value)) === index,
		);
		const unwitnessed = new Set(commands.map((schema) => schema.tag));
		for (const schema of commands)
			if (!alphabet.some((command) => command._tag === schema.tag))
				throw new Error(`Missing command ${schema.tag}`);
		const queue = [{ ...initial, depth: 0 }];
		const seen = new Map<string, S>();
		let accepted = 0;
		let rejected = 0;
		const depth = Math.max(6, trace.length);
		for (const node of queue) {
			if (node.depth === depth) continue;
			const key = JSON.stringify([node.version, node.state]);
			if (seen.has(key)) {
				if (!isDeepStrictEqual(seen.get(key), node.state))
					throw new Error("Ambiguous state key");
				continue;
			}
			seen.set(key, node.state);
			for (const command of alphabet) {
				const next = advance(node.state, node.version, command, true);
				if (next) {
					unwitnessed.delete(command._tag);
					accepted++;
					queue.push({ ...next, depth: node.depth + 1 });
				} else rejected++;
			}
		}
		if (unwitnessed.size)
			throw new Error(
				`No accepted execution for ${[...unwitnessed].join(", ")}`,
			);
		console.log(commands[0]?.tag, {
			depth,
			states: seen.size,
			accepted,
			rejected,
		});
	}
	return current.state;
}
