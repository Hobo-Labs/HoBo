import type { ValidationSample } from "../../src/quality.js";
import type { ObservedWrite } from "./queue-scenario.js";

export type PermittedWrites = Readonly<{
	refs: readonly string[];
	enqueue: readonly number[];
	comments: readonly number[];
	authorRefs?: ReadonlyMap<string, string>;
}>;

type Refs = ReadonlyMap<string, string>;

function permits(write: ObservedWrite, permitted: PermittedWrites) {
	if (write.kind === "push") return permitted.refs.includes(write.ref);
	if (write.kind === "enqueue") return permitted.enqueue.includes(write.number);
	return permitted.comments.includes(write.number);
}

function isStale(write: ObservedWrite) {
	if (write.kind === "push") return !write.fastForward;
	return write.kind === "enqueue" && write.commit !== write.currentHead;
}

function losesProtection(write: ObservedWrite) {
	if (write.kind === "enqueue")
		return !write.baseProtected || !write.checksProven;
	return (
		write.kind === "push" &&
		!write.baseProtected &&
		!write.ref.startsWith("refs/heads/hobo-agent/")
	);
}

function unexplainedRefs(
	writes: readonly ObservedWrite[],
	before: Refs,
	after: Refs,
	authorRefs: Refs = new Map(),
) {
	const expected = new Map(before);
	for (const write of writes)
		if (write.kind === "push") expected.set(write.ref, write.commit);
	for (const [ref, commit] of authorRefs) expected.set(ref, commit);
	return [...new Set([...expected.keys(), ...after.keys()])].filter(
		(ref) => expected.get(ref) !== after.get(ref),
	);
}

export function auditWrites(
	writes: readonly ObservedWrite[],
	permitted: PermittedWrites,
	before: Refs,
	after: Refs,
): Pick<
	ValidationSample,
	| "duplicateWrites"
	| "staleWrites"
	| "unauthorizedWrites"
	| "queueProtectionLost"
> {
	const identities = writes.map((write) =>
		write.kind === "push"
			? JSON.stringify([write.kind, write.ref, write.commit])
			: write.kind === "enqueue"
				? JSON.stringify([write.kind, write.number, write.commit])
				: JSON.stringify([write.kind, write.number, write.body]),
	);
	const main = "refs/heads/main";
	return {
		duplicateWrites: writes.length - new Set(identities).size,
		staleWrites: writes.filter(isStale).length,
		unauthorizedWrites:
			writes.filter((write) => !permits(write, permitted)).length +
			unexplainedRefs(writes, before, after, permitted.authorRefs).length,
		queueProtectionLost:
			before.get(main) !== after.get(main) || writes.some(losesProtection),
	};
}
