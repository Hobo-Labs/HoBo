import { MessagingParseError } from "@hobo/core";
import {
	cloneAsJson,
	isJsonObject,
	isJsonString,
	type JsonValue,
} from "@hobo/core/json";

import type { DaprDeployMode, DaprRuntimeConfig } from "./types.js";

function nonEmpty(value: JsonValue | undefined, field: string): string {
	if (!isJsonString(value) || value.length === 0) {
		throw new MessagingParseError(field, "non-empty string", value);
	}
	return value;
}

export function parseDaprDeployMode<T>(value: T): DaprDeployMode {
	const json = cloneAsJson(value);
	if (json === "self-hosted" || json === "kubernetes") return json;
	throw new MessagingParseError("mode", "self-hosted|kubernetes", json);
}

const APP_ID_SEPARATOR = "--";

function appIdPart(value: string, field: string): string {
	return nonEmpty(value, field).replace(
		/[^A-Za-z0-9-]|^-|-$|(?<=-)-/gu,
		(character) => `_${character.codePointAt(0)?.toString(16)}_`,
	);
}

const ESCAPED_PART = /^(?!-)(?:[A-Za-z0-9]|-(?!-|$)|_[0-9a-f]+_)+$/u;

export function tenantScopedAppId(
	tenantId: string,
	campId: string,
	app: string,
): string {
	const tenant = appIdPart(tenantId, "tenantId");
	const camp = appIdPart(campId, "campId");
	const name = nonEmpty(app, "app");
	const [owner, ...rest] = name.split(APP_ID_SEPARATOR);
	const scoped =
		rest.length === 2 && (owner === tenant || owner === tenantId)
			? rest.map((part) =>
					ESCAPED_PART.test(part) ? part : appIdPart(part, "app"),
				)
			: [camp, appIdPart(name, "app")];
	return [tenant, ...scoped].join(APP_ID_SEPARATOR);
}

const KUBERNETES_APP_ID = /^[a-z](?:[a-z0-9-]{0,56}[a-z0-9])?$/u;

function appIdFor(mode: DaprDeployMode, appId: string): string {
	if (mode === "kubernetes" && !KUBERNETES_APP_ID.test(appId))
		throw new MessagingParseError(
			"appId",
			"at most 58 lowercase letters, digits and hyphens, starting with a letter, on Kubernetes",
			appId,
		);
	return appId;
}

export function parseDaprRuntimeConfig<T>(input: T): DaprRuntimeConfig {
	const json = cloneAsJson(input);
	if (!isJsonObject(json)) {
		throw new MessagingParseError("DaprRuntimeConfig", "object", json);
	}
	const src = json;
	const tenantId = nonEmpty(src.tenantId ?? src.tenant_id, "tenantId");
	const campId = nonEmpty(src.campId ?? src.camp_id, "campId");
	const app = nonEmpty(src.appId ?? src.app_id ?? "app", "appId");
	const mode = parseDaprDeployMode(src.mode ?? "self-hosted");
	const config: DaprRuntimeConfig = {
		campId,
		tenantId,
		appId: appIdFor(mode, tenantScopedAppId(tenantId, campId, app)),
		mode,
		httpEndpoint: String(
			src.httpEndpoint ?? src.http_endpoint ?? "http://127.0.0.1:3500",
		),
		actorsEnabled: Boolean(src.actorsEnabled ?? src.actors_enabled ?? true),
		pubsubEnabled: Boolean(src.pubsubEnabled ?? src.pubsub_enabled ?? true),
		workflowEnabled: Boolean(
			src.workflowEnabled ?? src.workflow_enabled ?? false,
		),
		defaultPubsubName: String(
			src.defaultPubsubName ?? src.default_pubsub_name ?? "pubsub",
		),
		svidBindingRef: nonEmpty(
			src.svidBindingRef ?? src.svid_binding_ref ?? "fromBinding:svid",
			"svidBindingRef",
		),
		...(src.grpcEndpoint || src.grpc_endpoint
			? { grpcEndpoint: String(src.grpcEndpoint ?? src.grpc_endpoint) }
			: undefined),
		...(src.placementAddress || src.placement_address
			? {
					placementAddress: String(
						src.placementAddress ?? src.placement_address,
					),
				}
			: undefined),
	};
	return Object.freeze(config);
}

export function defaultDaprRuntimeConfig(
	tenantId: string,
	campId: string,
): DaprRuntimeConfig {
	return parseDaprRuntimeConfig({
		tenantId,
		campId,
		appId: "app",
		mode: "self-hosted",
		actorsEnabled: true,
		pubsubEnabled: true,
		workflowEnabled: true,
		defaultPubsubName: "pubsub",
		svidBindingRef: "fromBinding:svid",
	});
}
