import {
	isJsonObject,
	isJsonString,
	type JsonValue,
} from "../../json-inspect.js";
import type { Deployment } from "./actions.js";
import { type Copy, expired, isApp, isProvider, trustedURL } from "./types.js";

export function parseDeployment(value: JsonValue): Deployment | undefined {
	if (
		!isJsonObject(value) ||
		!isJsonObject(value.copy) ||
		!isJsonString(value.claim) ||
		!isJsonString(value.token)
	)
		return;
	const { id, provider, kind, url, verified, expiresAt, error, encrypted } =
		value.copy;
	if (
		!isJsonString(id) ||
		!isProvider(provider) ||
		(!isApp(kind) && kind !== "gateway" && kind !== "sandbox") ||
		(expiresAt !== undefined && !isJsonString(expiresAt))
	)
		return;
	const copy: Copy = { id, provider, kind, verified: verified === true };
	if (expiresAt !== undefined) copy.expiresAt = expiresAt;
	if (expired(copy)) return;
	if (encrypted === true) copy.encrypted = true;
	if (isJsonString(error)) copy.error = error;
	if (isJsonString(url)) copy.url = trustedURL(url, provider, false);
	return {
		claim: trustedURL(value.claim, provider, true),
		token: value.token,
		copy,
	};
}
