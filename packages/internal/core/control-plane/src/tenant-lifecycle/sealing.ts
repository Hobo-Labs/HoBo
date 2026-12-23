import type { EventEnvelope, EventInput, PrincipalRef } from "@hobo/core";
import { createEventEnvelope } from "@hobo/core";
import {
	cloneAsJson,
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonObject,
	parseJsonValue,
} from "@hobo/core/json";
import {
	checkPersonalValue,
	checkSealedEvent,
	type ParsedSealedEvent,
	parseSealedEvent,
} from "../_generated/cue/lifecycle/parse.js";
import type { PersonalValue } from "../_generated/cue/lifecycle/types.js";
import { CLOUD_EVENTS } from "../events.js";
import { ERASED_PRINCIPAL_PREFIX } from "../orchestrator/ownership.js";
import { TenantLifecycleError } from "./errors.js";
import { TENANT_LIFECYCLE_EVENTS } from "./facts.js";
import { bindingContext, type DataKey, type KeyRing } from "./keys.js";

export interface PersonalField {
	readonly subject: string;
	readonly path: readonly [string | number, ...(string | number)[]];
}

export type PersonalDataPolicy = (event: {
	readonly streamId: string;
	readonly type: string;
	readonly data: JsonValue;
}) => readonly PersonalField[];

export interface SealingScope {
	readonly tenant: string;
	readonly streamId: string;
	readonly actor: PrincipalRef;
}

type Path = PersonalValue["path"];

interface Located {
	readonly path: Path;
	readonly value: JsonValue;
}

interface Mention {
	readonly subject: string;
	readonly path: Path;
}

const SEALED_EVENT = "hobo.sealed-event/v1";

export function subjectMarker(reference: string): string {
	return `${ERASED_PRINCIPAL_PREFIX}${reference}`;
}

function humans(actor: PrincipalRef): string[] {
	const delegates =
		actor.delegatedBy === undefined ? [] : humans(actor.delegatedBy);
	return actor.kind === "user" ? [actor.id, ...delegates] : delegates;
}

function mentions(
	value: JsonValue,
	subjects: ReadonlySet<string>,
	path: Path,
): Mention[] {
	if (isJsonString(value))
		return subjects.has(value) ? [{ subject: value, path }] : [];
	if (isJsonArray(value))
		return value.flatMap((entry, index) =>
			mentions(entry, subjects, [...path, index]),
		);
	if (isJsonObject(value))
		return Object.entries(value).flatMap(([key, entry]) =>
			mentions(entry, subjects, [...path, key]),
		);
	return [];
}

function locate(root: JsonValue, path: Path): Located | undefined {
	const [first, ...rest] = path;
	let value: JsonValue | undefined = root;
	const segments: (string | number)[] = [];
	for (const segment of [first, ...rest]) {
		if (isJsonArray(value)) {
			segments.push(Number(segment));
			value = value[Number(segment)];
		} else if (isJsonObject(value) && Object.hasOwn(value, String(segment))) {
			segments.push(String(segment));
			value = value[String(segment)];
		} else return undefined;
		if (value === undefined) return undefined;
	}
	const [root0 = first, ...others] = segments;
	return { path: [root0, ...others], value };
}

function replace(
	value: JsonValue,
	path: readonly (string | number)[],
	next: JsonValue,
): JsonValue {
	const [segment, ...rest] = path;
	if (segment === undefined) return next;
	if (isJsonArray(value))
		return value.map((entry, index) =>
			index === segment ? replace(entry, rest, next) : entry,
		);
	if (!isJsonObject(value))
		throw new TenantLifecycleError(
			"sealed-event-invalid",
			"a personal value has no place in its event",
		);
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => [
			key,
			key === segment ? replace(entry, rest, next) : entry,
		]),
	);
}

function personalContext(tenant: string, value: PersonalValue): string {
	return bindingContext("personal", tenant, value.subject, value.key);
}

function eventContext(
	event: { readonly tenant: string; readonly streamId: string; type: string },
	key: string,
	people: readonly string[],
): string {
	return bindingContext(
		"event",
		event.tenant,
		event.streamId,
		event.type,
		key,
		...people,
	);
}

export async function sealEvent(
	ring: KeyRing,
	tenantKey: DataKey,
	scope: SealingScope,
	input: EventInput,
	policy: PersonalDataPolicy,
): Promise<EventInput> {
	const data = cloneAsJson(input.data ?? {});
	const idempotencyKey = input.meta?.idempotencyKey;
	const original = {
		actor: cloneAsJson(scope.actor),
		data,
		meta: cloneAsJson(input.meta ?? {}),
	};
	const subjects = new Set(humans(scope.actor));
	const declared = policy({
		streamId: scope.streamId,
		type: input.type,
		data,
	}).map(
		({ subject, path }): Mention => ({ subject, path: ["data", ...path] }),
	);
	const names = [...declared, ...mentions(original.data, subjects, ["data"])];
	const fields = [
		...(input.type === CLOUD_EVENTS.SubjectErasureRequested
			? names.filter(({ path }) => path.length !== 2 || path[1] !== "subject")
			: names),
		...mentions(original.actor, subjects, ["actor"]),
		...mentions(original.meta, subjects, ["meta"]),
	].sort((left, right) => right.path.length - left.path.length);
	let document: JsonValue = original;
	const personal: PersonalValue[] = [];
	for (const field of fields) {
		const found = locate(document, field.path);
		const reference = tenantKey.subject(field.subject);
		const marker = subjectMarker(reference);
		if (found === undefined || found.value === marker) continue;
		document = replace(document, found.path, marker);
		const key = await ring.writing({
			tenant: scope.tenant,
			subject: reference,
		});
		if (key === "shredded") continue;
		const sealed = { path: found.path, subject: reference, key: key.id };
		personal.push({
			...sealed,
			body: key.seal(
				JSON.stringify(found.value),
				personalContext(scope.tenant, { ...sealed, body: "" }),
			),
		});
	}
	const people = [...new Set(personal.map(({ subject }) => subject))];
	const sealed = {
		sealed: SEALED_EVENT,
		key: tenantKey.id,
		body: tenantKey.seal(
			JSON.stringify({ document, personal }),
			eventContext({ ...scope, type: input.type }, tenantKey.id, people),
		),
		...(people.length > 0 ? { people } : undefined),
	};
	return {
		type: input.type,
		...(input.v === undefined ? undefined : { v: input.v }),
		data: parseSealedEvent(sealed),
		...(isJsonString(idempotencyKey) && idempotencyKey.length > 0
			? {
					meta: {
						idempotencyKey: tenantKey.reference(
							"idempotency",
							scope.streamId,
							idempotencyKey,
						),
					},
				}
			: undefined),
	};
}

export function pseudonymousActor(
	key: DataKey,
	actor: PrincipalRef,
): PrincipalRef {
	return {
		kind: actor.kind,
		id: actor.kind === "user" ? subjectMarker(key.subject(actor.id)) : actor.id,
		...(actor.delegatedBy === undefined
			? undefined
			: { delegatedBy: pseudonymousActor(key, actor.delegatedBy) }),
	};
}

export function sealOf(event: EventEnvelope): ParsedSealedEvent | undefined {
	const checked = checkSealedEvent(event.data);
	return checked.ok ? checked.value : undefined;
}

export async function openEvent(
	ring: KeyRing,
	event: EventEnvelope,
): Promise<EventEnvelope> {
	const sealed = sealOf(event);
	if (sealed === undefined) return event;
	const key = await ring.reading({ tenant: event.tenant }, sealed.key);
	const { meta: _stored, ...envelope } = event;
	if (key === "shredded")
		return createEventEnvelope({
			...envelope,
			type: TENANT_LIFECYCLE_EVENTS.EventErased,
			data: {},
		});
	const opened: JsonObject = parseJsonObject(
		key.open(sealed.body, eventContext(event, sealed.key, sealed.people ?? [])),
	);
	let document: JsonValue = opened.document ?? {};
	for (const entry of isJsonArray(opened.personal)
		? [...opened.personal].reverse()
		: []) {
		const checked = checkPersonalValue(entry);
		if (!checked.ok)
			throw new TenantLifecycleError(
				"sealed-event-invalid",
				"a sealed event holds a malformed personal value",
			);
		const { value } = checked;
		const found = locate(document, value.path);
		if (found?.value !== subjectMarker(value.subject)) continue;
		const personalKey = await ring.reading(
			{ tenant: event.tenant, subject: value.subject },
			value.key,
		);
		if (personalKey === "shredded") continue;
		document = replace(
			document,
			value.path,
			parseJsonValue(
				personalKey.open(value.body, personalContext(event.tenant, value)),
			),
		);
	}
	if (!isJsonObject(document))
		throw new TenantLifecycleError(
			"sealed-event-invalid",
			"a sealed event holds no document",
		);
	return createEventEnvelope({
		...envelope,
		actor: document.actor,
		data: document.data,
		...(isJsonObject(document.meta) && Object.keys(document.meta).length > 0
			? { meta: document.meta }
			: undefined),
	});
}
