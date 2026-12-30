import { GITHUB_APP_CREDENTIAL_KEYS } from "@hobo/ci-cli";
import { createControlAuthenticator } from "@hobo/ci-gh-actions";
import {
	acceptRelaySetupValue,
	relayConfigurationGaps,
} from "@hobo/relay/preflight";
import { isJsonObject, isJsonString } from "./json.js";
import type { ClientRequest } from "./mcp-store-choice.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
	preserveStoreReceiptFailure,
} from "./owner-device-failure.js";
import type { RelaySetupStore } from "./owner-relay-store.js";
import {
	loadRelayJoinedYards,
	loadRelayYard,
	resolveRelayPlacement,
} from "./platform/ci-relay-yard.js";

const token = "HOBO_CI_ACCOUNT_TOKEN";
const controls = "HOBO_CI_CONTROL_TOKENS_JSON";
const configuration = "HOBO_CI_CONFIG_JSON";
const invitation = "HOBO_CI_BOOTSTRAP_TOKEN_SHA256";
const originKey = "HOBO_CI_PUBLIC_URL";
const account = "HOBO_CI_BOOTSTRAP_ACCOUNT_ID";
const prompts = new Map([
	[
		configuration,
		{
			title: "Relay configuration",
			description:
				"Use the approved CI configuration JSON for this deployment.",
			maxLength: 24576,
		},
	],
	[
		controls,
		{
			title: "Account access policy",
			description:
				"Use the approved control credentials JSON with token digests and GitHub installation IDs.",
			maxLength: 24576,
		},
	],
	[
		token,
		{
			title: "Relay account token",
			description:
				"Use a HoBo account token with only policy:read for this installation. Never use a GitHub token.",
			maxLength: 1024,
		},
	],
	[
		invitation,
		{
			title: "Invitation digest",
			description:
				"Enter the 64 lowercase hexadecimal characters of the SHA-256 digest. Keep the invitation itself private.",
			maxLength: 64,
		},
	],
]);

function refuse(): never {
	throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
}

export async function ownerRelayTarget(cwd: string) {
	const yard = await loadRelayYard(cwd);
	if (!yard) refuse();
	const {
		productionOrigin: origin,
		repository,
		project,
	} = resolveRelayPlacement(
		yard,
		"production",
		await loadRelayJoinedYards(cwd, yard, "bitwardenRelayJunction"),
	);
	if (
		!origin ||
		!repository ||
		!project ||
		acceptRelaySetupValue(originKey, origin) !== origin
	)
		refuse();
	return { origin, repository, project };
}

async function principal(
	values: ReadonlyMap<string, string>,
	installationId: number,
	mode: "setup" | "monitoring" = "setup",
) {
	const text = values.get(controls);
	const secret = values.get(token);
	if (!text || !secret || !/^[!-~]{32,1024}$/.test(secret)) return;
	try {
		const result = await createControlAuthenticator(text)(`Bearer ${secret}`);
		if (
			result?.installationIds.includes(installationId) &&
			result.scopes.includes("policy:read") &&
			(mode === "setup" ||
				result.scopes.every((scope) => scope === "policy:read"))
		)
			return result.accountId;
	} catch {
		return;
	}
}

async function readSettings(setup: RelaySetupStore, signal: AbortSignal) {
	const saved = new Map<string, string>();
	for (const name of [
		...GITHUB_APP_CREDENTIAL_KEYS,
		originKey,
		account,
		...prompts.keys(),
	]) {
		checkOwnerSignal(signal);
		const value = await setup.read(name, signal);
		if (value !== undefined) saved.set(name, value);
	}
	return saved;
}

async function retrySettingsRead(
	setup: RelaySetupStore,
	request: ClientRequest,
	signal: AbortSignal,
) {
	for (;;) {
		checkOwnerSignal(signal);
		const entries = await readSettings(setup, signal).catch(
			preserveStoreReceiptFailure,
		);
		checkOwnerSignal(signal);
		if (entries) return entries;
		const answer = await request("elicitation/create", {
			mode: "form",
			ownerRelay: true,
			message:
				"HoBo could not read the connected Bitwarden project. Your pending values are still here. Restore read access, then recheck without resending the previous write.",
			recovery: {
				heading: "Check Bitwarden access",
				submit: "Retry read",
				links: [],
			},
			requestedSchema: { type: "object", properties: {} },
		});
		if (!isJsonObject(answer) || answer.action !== "accept")
			throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
	}
}

async function requestSetting(
	request: ClientRequest,
	name: string,
	retry: boolean,
) {
	const field = prompts.get(name);
	if (!field) refuse();
	const response = await request("elicitation/create", {
		mode: "form",
		ownerRelay: true,
		message: retry
			? "That value did not match the relay configuration. Check it and try again."
			: "Restore the missing relay setting in the connected Bitwarden project.",
		requestedSchema: {
			type: "object",
			properties: { [name]: { type: "string", ...field } },
			required: [name],
			additionalProperties: false,
		},
	});
	if (!isJsonObject(response) || response.action !== "accept")
		throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
	const fields = response.content;
	if (!isJsonObject(fields) || Object.keys(fields).length !== 1) refuse();
	const value = fields[name];
	if (!isJsonString(value)) refuse();
	return name === token ? value : acceptRelaySetupValue(name, value);
}

async function recheckSavedAccess(
	setup: RelaySetupStore,
	request: ClientRequest,
	signal: AbortSignal,
	saved: ReadonlyMap<string, string>,
	installationId: number,
) {
	checkOwnerSignal(signal);
	const reply = await request("elicitation/create", {
		mode: "form",
		ownerRelay: true,
		message: `The saved relay token and access policy could not confirm policy reads for GitHub installation ${installationId} and the configured account. Check HOBO_CI_ACCOUNT_TOKEN and HOBO_CI_CONTROL_TOKENS_JSON in the connected Bitwarden project. After correcting them, recheck here. Your pending inputs are still available. HoBo will not overwrite either entry.`,
		recovery: {
			heading: "Check relay account access",
			submit: "Recheck access",
			links: [],
		},
		requestedSchema: {
			type: "object",
			properties: {},
			additionalProperties: false,
		},
	});
	checkOwnerSignal(signal);
	if (!isJsonObject(reply) || reply.action !== "accept")
		throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
	const current = await retrySettingsRead(setup, request, signal);
	if (current.size !== saved.size) refuse();
	for (const [name, value] of saved) {
		if (!current.has(name)) refuse();
		if (name !== controls && name !== token && current.get(name) !== value)
			refuse();
	}
	return current;
}

async function selectCorrection(
	request: ClientRequest,
	saved: ReadonlyMap<string, string>,
) {
	const editable = [controls, token].filter((name) => !saved.has(name));
	if (editable.length === 1) return editable[0];
	if (!editable.length) refuse();
	const result = await request("elicitation/create", {
		mode: "form",
		ownerRelay: true,
		message:
			"The token and access policy must authorize policy reads for this GitHub installation. Choose one to correct.",
		requestedSchema: {
			type: "object",
			properties: {
				edit: {
					type: "string",
					title: "Correct a setting",
					oneOf: editable.map((name) => ({
						const: name,
						title: prompts.get(name)?.title ?? name,
					})),
				},
			},
			required: ["edit"],
			additionalProperties: false,
		},
	});
	if (
		!isJsonObject(result) ||
		result.action !== "accept" ||
		!isJsonObject(result.content)
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
	const choice = result.content.edit;
	if (!isJsonString(choice) || !editable.includes(choice)) refuse();
	return choice;
}

async function approve(
	request: ClientRequest,
	missing: ReadonlyMap<string, string>,
	origin: string,
) {
	const names = [...missing.keys()].map(
		(name) =>
			prompts.get(name)?.title ??
			(name === account ? "Owner account ID" : "Production origin"),
	);
	const result = await request("elicitation/create", {
		mode: "form",
		ownerRelay: true,
		message: `Save these verified settings for ${origin} in Bitwarden? Existing entries will be preserved. ${names.join(", ")}.`,
		requestedSchema: {
			type: "object",
			properties: {
				save: { type: "boolean", title: "Save missing relay settings" },
			},
			required: ["save"],
			additionalProperties: false,
		},
	});
	if (
		!isJsonObject(result) ||
		result.action !== "accept" ||
		!isJsonObject(result.content) ||
		result.content.save !== true
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
}

export async function recoverRelaySettings(
	setup: RelaySetupStore,
	request: ClientRequest,
	signal: AbortSignal,
	origin: string,
	installationId: number,
) {
	let saved = await retrySettingsRead(setup, request, signal);
	if (saved.has(originKey) && saved.get(originKey) !== origin) refuse();
	const values = new Map(saved);
	values.set(originKey, origin);
	let retry = false;
	for (;;) {
		checkOwnerSignal(signal);
		for (const name of prompts.keys()) {
			while (!values.has(name)) {
				checkOwnerSignal(signal);
				const answer = await requestSetting(request, name, retry);
				if (answer) values.set(name, answer);
				retry = !answer;
			}
		}
		checkOwnerSignal(signal);
		const owner = await principal(values, installationId);
		if (!owner || (saved.has(account) && saved.get(account) !== owner)) {
			if (saved.has(controls) && saved.has(token)) {
				saved = await recheckSavedAccess(
					setup,
					request,
					signal,
					saved,
					installationId,
				);
				for (const [name, value] of saved) values.set(name, value);
				continue;
			}
			const field = await selectCorrection(request, saved);
			if (!field) refuse();
			values.delete(field);
			retry = true;
			continue;
		}
		values.set(account, owner);
		const runtime = new Map(values);
		runtime.delete(token);
		const gaps = relayConfigurationGaps(Object.fromEntries(runtime), origin);
		if (!gaps.missing.length && !gaps.invalid.length) break;
		const repair = [...gaps.missing, ...gaps.invalid];
		for (const name of repair) {
			if (saved.has(name) || !prompts.has(name)) refuse();
			values.delete(name);
		}
		retry = true;
	}
	checkOwnerSignal(signal);
	const missing = new Map([...values].filter(([name]) => !saved.has(name)));
	while (missing.size) {
		await approve(request, missing, origin);
		checkOwnerSignal(signal);
		await setup
			.deposit(new Map(missing), signal)
			.catch(preserveStoreReceiptFailure);
		checkOwnerSignal(signal);
		const after = await retrySettingsRead(setup, request, signal);
		for (const [name, value] of values) {
			if (after.get(name) === value) missing.delete(name);
			else if (after.has(name) || !missing.has(name)) refuse();
		}
	}
	checkOwnerSignal(signal);
	const accountId = values.get(account);
	if (!accountId) refuse();
	return accountId;
}

export async function relayReadCredential(input: {
	setup: Pick<RelaySetupStore, "read">;
	origin: string;
	accountId: string;
	installationId: number;
	signal: AbortSignal;
}) {
	const values = new Map<string, string>();
	for (const name of [originKey, account, controls, token]) {
		checkOwnerSignal(input.signal);
		const value = await input.setup.read(name, input.signal);
		if (!value) return;
		values.set(name, value);
	}
	if (
		values.get(originKey) !== input.origin ||
		values.get(account) !== input.accountId ||
		(await principal(values, input.installationId, "monitoring")) !==
			input.accountId
	)
		return;
	return values.get(token);
}
