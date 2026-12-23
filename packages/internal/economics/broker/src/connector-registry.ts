import {
	type ConnectorDescriptor,
	type CredentialRefConnectorAuth,
	createExtensionRegistry,
} from "@hobo/core";
import {
	cloneAsJson,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "@hobo/core/json";
import { BROKER_EVENTS, type BrokerEvent, brokerEvent } from "./events.js";
import { BrokerParseError } from "./policies.js";
import type { ConnectorConfig, ConnectorKind } from "./types.js";

export interface BrokerConnectorDefinition
	extends ConnectorDescriptor<string, string, CredentialRefConnectorAuth> {
	readonly requiredSettings: readonly string[];
	readonly httpsOrigins?: Readonly<Record<string, string>>;
}

function validateOrigins(
	settings: JsonObject,
	definition: BrokerConnectorDefinition,
): void {
	for (const [setting, host] of Object.entries(definition.httpsOrigins ?? {})) {
		const value = Object.hasOwn(settings, setting)
			? settings[setting]
			: undefined;
		if (value === undefined) continue;
		try {
			const origin = isJsonString(value) ? new URL(value) : undefined;
			if (
				origin?.protocol === "https:" &&
				origin.username === "" &&
				origin.password === "" &&
				origin.host === host &&
				origin.href === `https://${host}/`
			)
				continue;
		} catch {}
		throw new BrokerParseError(
			"invalid-connector-origin",
			`invalid-connector-origin: ${definition.id} ${setting} must be the HTTPS origin for ${host} without credentials, a path, query, or fragment`,
		);
	}
}

export function parseConnectorConfig(
	input: JsonValue | undefined,
	definitions: readonly BrokerConnectorDefinition[] = [],
): ConnectorConfig {
	if (input === null || !isJsonObject(input) || Array.isArray(input)) {
		throw new BrokerParseError(
			"invalid-connector",
			"invalid-connector: expected an object",
		);
	}
	// SAFETY: assertion required at this I/O or test boundary.
	const raw = input as JsonObject;
	const id = raw.id;
	if (!isJsonString(id) || id.length === 0) {
		throw new BrokerParseError(
			"invalid-connector",
			"invalid-connector: id must be a non-empty string",
		);
	}
	const kind = raw.kind;
	const definition = definitions.find((entry) => entry.id === kind);
	if (definition === undefined || !isJsonString(kind) || kind.length === 0) {
		throw new BrokerParseError(
			"invalid-connector-kind",
			`invalid-connector-kind: ${String(kind)} has no registered connector definition`,
		);
	}
	const displayName = raw.displayName ?? raw.display_name;
	if (!isJsonString(displayName) || displayName.length === 0) {
		throw new BrokerParseError(
			"invalid-connector",
			"invalid-connector: displayName must be a non-empty string",
		);
	}
	const settingsRaw = raw.settings ?? {};
	if (
		settingsRaw === null ||
		!isJsonObject(settingsRaw) ||
		Array.isArray(settingsRaw)
	) {
		throw new BrokerParseError(
			"invalid-connector",
			"invalid-connector: settings must be a string map",
		);
	}
	const settings: Record<string, string> = Object.fromEntries(
		Object.entries(settingsRaw).filter((entry): entry is [string, string] =>
			isJsonString(entry[1]),
		),
	);
	const missing = definition.requiredSettings.filter(
		(required) => settings[required] === undefined || settings[required] === "",
	);
	if (missing.length > 0) {
		throw new BrokerParseError(
			"connector-settings-missing",
			`connector-settings-missing: ${kind} requires settings ${missing.join(", ")}`,
		);
	}
	validateOrigins(settingsRaw, definition);
	const credentialRef = raw.credentialRef ?? raw.credential_ref;
	return {
		id,
		kind,
		displayName,
		settings,
		...(isJsonString(credentialRef) && credentialRef.length > 0
			? { credentialRef }
			: undefined),
		enabled: raw.enabled !== false,
	};
}

export interface ConnectorRegistry {
	register(input: JsonValue | undefined): {
		connector: ConnectorConfig;
		event: BrokerEvent;
	};
	disable(id: string): BrokerEvent;
	list(): ConnectorConfig[];
	byKind(kind: ConnectorKind): ConnectorConfig[];
	missingKinds(required: readonly ConnectorKind[]): ConnectorKind[];
}

export function createConnectorRegistry(
	initial: readonly unknown[] = [],
	definitions: readonly BrokerConnectorDefinition[] = [],
): ConnectorRegistry {
	const connectors = createExtensionRegistry<ConnectorConfig>(
		"hobo.broker-connector/v1",
		[],
		{ duplicates: "replace", order: "registration" },
	);
	const refuseDuplicate = (id: string): never => {
		throw new BrokerParseError(
			"connector-duplicate",
			`connector-duplicate: ${id} is already registered`,
		);
	};
	const list = (): ConnectorConfig[] =>
		connectors.list().map(({ extension }) => extension);
	for (const entry of initial) {
		const connector = parseConnectorConfig(cloneAsJson(entry), definitions);
		if (connectors.has(connector.id)) refuseDuplicate(connector.id);
		connectors.register(connector.id, connector);
	}
	return {
		register(input) {
			const connector = parseConnectorConfig(input, definitions);
			if (connectors.get(connector.id)?.enabled) refuseDuplicate(connector.id);
			connectors.register(connector.id, connector);
			return {
				connector,
				event: brokerEvent(BROKER_EVENTS.ConnectorRegistered, {
					connectorId: connector.id,
					kind: connector.kind,
					displayName: connector.displayName,
					enabled: connector.enabled,
				}),
			};
		},
		disable(id) {
			const existing = connectors.get(id);
			if (existing === undefined) {
				throw new BrokerParseError(
					"connector-unknown",
					`connector-unknown: ${id} is not registered`,
				);
			}
			connectors.register(id, { ...existing, enabled: false });
			return brokerEvent(BROKER_EVENTS.ConnectorDisabled, {
				connectorId: id,
				kind: existing.kind,
			});
		},
		list,
		byKind: (kind) =>
			list().filter(
				(connector) => connector.kind === kind && connector.enabled,
			),
		missingKinds(required) {
			const enabledKinds = new Set(
				list()
					.filter((connector) => connector.enabled)
					.map((connector) => connector.kind),
			);
			return required.filter((kind) => !enabledKinds.has(kind));
		},
	};
}

// Fold `connector.Registered`/`connector.Disabled` facts back into the
// registry read model — rebuildable from zero, the event stream is truth.
export function foldConnectorRegistry(
	events: Iterable<{ type: string; data?: unknown }>,
): Array<{ connectorId: string; kind: string; enabled: boolean }> {
	const rows = new Map<
		string,
		{ connectorId: string; kind: string; enabled: boolean }
	>();
	for (const event of events) {
		// SAFETY: assertion required at this I/O or test boundary.
		const data = (event.data ?? {}) as JsonObject;
		const connectorId = data.connectorId;
		if (!isJsonString(connectorId) || connectorId.length === 0) continue;
		if (event.type === BROKER_EVENTS.ConnectorRegistered) {
			rows.set(connectorId, {
				connectorId,
				kind: isJsonString(data.kind) ? data.kind : "custom",
				enabled: data.enabled !== false,
			});
		} else if (event.type === BROKER_EVENTS.ConnectorDisabled) {
			const existing = rows.get(connectorId);
			if (existing !== undefined)
				rows.set(connectorId, { ...existing, enabled: false });
		}
	}
	return [...rows.values()];
}
