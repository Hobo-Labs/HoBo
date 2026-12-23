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
import { TenantLifecycleError } from "./errors.js";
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

interface Mention {
	readonly subject: string;
	readonly path: Path;
}

const SEALED_EVENT = "hobo.sealed-event/v1";

export function subjectMarker(reference: string): string {
	return `subject:${reference}`;
}

function people(actor: PrincipalRef): string[] {
	const delegates =
		actor.delegatedBy === undefined ? [] : people(actor.delegatedBy);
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

function at(value: JsonValue, path: Path): JsonValue | undefined {
	let found: JsonValue | undefined = value;
	for (const segment of path) {
		if (isJsonArray(found)) found = found[Number(segment)];
		else if (isJsonObject(found) && Object.hasOwn(found, String(segment)))
			found = found[String(segment)];
		else return undefined;
	}
	return found;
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
): string {
	return bindingContext("event", event.tenant, event.streamId, event.type, key);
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
	const declared = policy({
		streamId: scope.streamId,
		type: input.type,
		data,
	}).map(
		({ subject, path }): Mention => ({
			subject,
			path: ["data", ...path],
		}),
	);
	const subjects = new Set(people(scope.actor));
	const personal: PersonalValue[] = [];
	const fields = [
		...declared,
		...mentions(original.actor, subjects, ["actor"]),
		...mentions(original.data, subjects, ["data"]),
		...mentions(original.meta, subjects, ["meta"]),
	];
	let document: JsonValue = original;
	for (const { subject, path } of fields) {
		const covered = declared.some(
			(field) =>
				field.path.length < path.length &&
				field.path.every((segment, index) => path[index] === segment),
		);
		const value = at(document, path);
		if (covered || value === undefined) continue;
		const reference = tenantKey.subject(subject);
		const marker = subjectMarker(reference);
		if (value === marker) continue;
		document = replace(document, path, marker);
		const key = await ring.writing({
			tenant: scope.tenant,
			subject: reference,
		});
		if (key === "shredded") continue;
		const sealed = { path, subject: reference, key: key.id };
		personal.push({
			...sealed,
			body: key.seal(
				JSON.stringify(value),
				personalContext(scope.tenant, { ...sealed, body: "" }),
			),
		});
	}
	const sealed = {
		sealed: SEALED_EVENT,
		key: tenantKey.id,
		body: tenantKey.seal(
			JSON.stringify({ document, personal }),
			eventContext({ ...scope, type: input.type }, tenantKey.id),
		),
	};
	return {
		type: input.type,
		...(input.v === undefined ? undefined : { v: input.v }),
		data: parseSealedEvent(sealed),
		...(isJsonString(idempotencyKey)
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
	if (key === "shredded")
		return createEventEnvelope({
			...event,
			data: {},
			meta: { ...event.meta, erased: true },
		});
	const opened: JsonObject = parseJsonObject(
		key.open(sealed.body, eventContext(event, sealed.key)),
	);
	let document: JsonValue = opened.document ?? {};
	for (const entry of isJsonArray(opened.personal) ? opened.personal : []) {
		const checked = checkPersonalValue(entry);
		if (!checked.ok)
			throw new TenantLifecycleError(
				"sealed-event-invalid",
				"a sealed event holds a malformed personal value",
			);
		const { value } = checked;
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
	const { meta: _stored, ...envelope } = event;
	return createEventEnvelope({
		...envelope,
		actor: document.actor,
		data: document.data,
		...(isJsonObject(document.meta) && Object.keys(document.meta).length > 0
			? { meta: document.meta }
			: undefined),
	});
}
