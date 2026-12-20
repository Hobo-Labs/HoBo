import { GITHUB_APP_CREDENTIAL_KEYS } from "@hobo/ci";
import {
	acceptRelaySetupValue,
	RELAY_SETUP_ENTRIES,
} from "@hobo/relay/preflight";
import { isJsonObject, isJsonString, type JsonObject } from "./json.js";
import type { ClientRequest } from "./mcp-store-choice.js";
import {
	lookupOwnerApp,
	type OwnerAppTarget,
	verifyOwnerApp,
} from "./owner-app-verify.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
} from "./owner-device-failure.js";
import type { RelaySetupStore } from "./owner-relay-store.js";

const appId = "HOBO_CI_GITHUB_APP_ID";
const clientId = "HOBO_CI_GITHUB_APP_CLIENT_ID";
const checks = { lookup: lookupOwnerApp, verify: verifyOwnerApp };

async function readApp(store: RelaySetupStore, signal: AbortSignal) {
	const saved = new Map<string, string>();
	for (const name of GITHUB_APP_CREDENTIAL_KEYS) {
		checkOwnerSignal(signal);
		const value = await store.read(name);
		if (value === undefined) continue;
		if (!acceptRelaySetupValue(name, value))
			throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
		saved.set(name, value);
	}
	return saved;
}

function fields(names: readonly string[]) {
	return Object.fromEntries(
		names.map((name) => {
			const field = RELAY_SETUP_ENTRIES.find((entry) => entry.name === name);
			if (!field) throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
			return [
				name,
				{
					type: "string",
					title: field.title,
					description: field.description,
					maxLength: name === "HOBO_CI_GITHUB_APP_PRIVATE_KEY" ? 32768 : 1024,
				},
			];
		}),
	);
}

export async function recoverOwnerApp(
	store: RelaySetupStore,
	request: ClientRequest,
	signal: AbortSignal,
	target: OwnerAppTarget & { project: string },
	dependencies = checks,
) {
	const pending = new Map<string, string>();
	const form = async (message: string, properties: JsonObject) => {
		checkOwnerSignal(signal);
		const reply = await request("elicitation/create", {
			mode: "form",
			ownerApp: true,
			message,
			requestedSchema: {
				type: "object",
				properties,
				required: Object.keys(properties),
				additionalProperties: false,
			},
		});
		checkOwnerSignal(signal);
		if (
			!isJsonObject(reply) ||
			reply.action !== "accept" ||
			!isJsonObject(reply.content) ||
			Object.keys(reply.content).some(
				(name) => !Object.hasOwn(properties, name),
			)
		)
			throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
		return reply.content;
	};
	let correction = false;
	let lookup = true;
	for (;;) {
		const saved = await readApp(store, signal).catch(() => undefined);
		if (!saved) {
			await form(
				"Check the existing GitHub App entries and read access in Bitwarden. Continue to check again. No deployment has started.",
				{},
			);
			continue;
		}
		for (const name of saved.keys()) pending.delete(name);
		if (lookup && !saved.has(appId) && !pending.has(appId)) {
			lookup = false;
			const hint = await dependencies.lookup(
				target.project,
				signal,
				target.origin,
			);
			if (hint) pending.set(appId, hint.appId);
		}
		const missing = GITHUB_APP_CREDENTIAL_KEYS.filter(
			(name) => name !== clientId && !saved.has(name) && !pending.has(name),
		);
		if (missing.length) {
			const content = await form(
				correction
					? "Correct the remaining fields. Your other entries are still available."
					: "Supply only the missing credentials for the existing GitHub App. HoBo will verify the App and installation before asking to save.",
				fields(missing),
			);
			for (const name of missing) {
				const input = content[name];
				const value = isJsonString(input)
					? acceptRelaySetupValue(name, input)
					: undefined;
				if (value) pending.set(name, value);
			}
			correction = missing.some((name) => !pending.has(name));
			if (correction) continue;
		}
		const entries = new Map([...saved, ...pending]);
		checkOwnerSignal(signal);
		let verified = await dependencies.verify(entries, signal, target);
		if (verified && "organizationRunnersRequired" in verified) {
			const approval = await form(
				`The installed App for ${target.repository} can manage organization runners. No permission change will be requested.`,
				{
					runners: {
						type: "boolean",
						title: "Use this GitHub App with runner management access",
					},
				},
			);
			if (approval.runners !== true)
				throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
			verified = await dependencies.verify(entries, signal, {
				...target,
				organizationRunners: true,
			});
		}
		if (!verified || "organizationRunnersRequired" in verified) {
			const editable = [...pending.keys()];
			const options = editable.map((name) => ({
				const: name,
				title: `Edit ${RELAY_SETUP_ENTRIES.find((entry) => entry.name === name)?.title ?? name}`,
			}));
			const reply = await form(
				`GitHub could not confirm the App, webhook settings and installation for ${target.repository}. Check saved entries in Bitwarden or retry.`,
				options.length
					? {
							retryField: {
								type: "string",
								title: "Next step",
								oneOf: [{ const: "retry", title: "Check again" }, ...options],
							},
						}
					: {},
			);
			if (isJsonString(reply.retryField)) pending.delete(reply.retryField);
			continue;
		}
		checkOwnerSignal(signal);
		if (!saved.has(clientId)) entries.set(clientId, verified.clientId);
		if (entries.size !== GITHUB_APP_CREDENTIAL_KEYS.length)
			throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
		if (saved.size === entries.size)
			return { installationId: verified.installationId, entries };
		const approval = await form(
			`GitHub confirmed the App and installation for ${target.repository}. HoBo checks the format of the webhook and client secrets. They still need a live webhook and OAuth test.`,
			{
				save: {
					type: "boolean",
					title: "Save missing GitHub App entries in Bitwarden",
				},
			},
		);
		if (approval.save !== true)
			throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
		const stored = await store
			.deposit(
				new Map(
					GITHUB_APP_CREDENTIAL_KEYS.map((name) => [
						name,
						entries.get(name) ?? "",
					]),
				),
				signal,
			)
			.then(
				() => true,
				() => false,
			);
		checkOwnerSignal(signal);
		if (stored) return { installationId: verified.installationId, entries };
		await form(
			"Bitwarden could not confirm every entry. Check store access and continue to reconcile saved entries. HoBo will keep existing values.",
			{},
		);
	}
}
