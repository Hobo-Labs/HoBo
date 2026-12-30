import {
	GITHUB_APP_CREDENTIAL_KEYS,
	storeOwnershipRefusal,
} from "@hobo/ci-cli";
import {
	acceptRelaySetupValue,
	RELAY_SETUP_ENTRIES,
} from "@hobo/relay/preflight";
import { isJsonString } from "./json.js";
import type { ClientRequest } from "./mcp-store-choice.js";
import { checkOwnerAppAccess } from "./owner-app-access.js";
import { confirmOwnerAccess } from "./owner-app-guidance.js";
import {
	type AppHint,
	appId,
	appRecoveryStep,
	clientId,
	githubActions,
	nextAppStep,
	ownerAppForm,
	secrets,
	signingKey,
} from "./owner-app-steps.js";
import {
	diagnoseOwnerApp,
	lookupOwnerApp,
	type OwnerAppTarget,
	type RegistrationFailure,
} from "./owner-app-verify.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
	preserveStoreReceiptFailure,
} from "./owner-device-failure.js";
import type { RelaySetupStore } from "./owner-relay-store.js";

export type AppChecks = {
	lookup: (
		name: string,
		signal: AbortSignal,
		origin: string,
	) => Promise<AppHint | RegistrationFailure | undefined>;
	verify: (
		entries: ReadonlyMap<string, string>,
		signal: AbortSignal,
		target: OwnerAppTarget,
	) => Promise<Awaited<ReturnType<typeof diagnoseOwnerApp>> | undefined>;
	access?: typeof checkOwnerAppAccess;
};
type DepositOutcome = Readonly<{
	stored: boolean;
	refusal?: string | undefined;
}>;
const checks = {
	lookup: lookupOwnerApp,
	verify: diagnoseOwnerApp,
	access: checkOwnerAppAccess,
};
async function readApp(store: RelaySetupStore, signal: AbortSignal) {
	const saved = new Map<string, string>();
	for (const name of GITHUB_APP_CREDENTIAL_KEYS) {
		checkOwnerSignal(signal);
		const value = await store.read(name, signal);
		if (value !== undefined) saved.set(name, value);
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
					maxLength: name === signingKey ? 32768 : 1024,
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
	dependencies: AppChecks = checks,
	rotation?: string,
) {
	const pending = new Map<string, string>();
	const stale = new Map<string, string>();
	const form = ownerAppForm(request, signal);
	let submitted: Map<string, string> | undefined;
	let hint: AppHint | undefined;
	let authorization: "unchecked" | "authorized" | "signed" = "unchecked";
	let disabled = false;
	let correction = false;
	let consentForKey: string | undefined;
	for (;;) {
		checkOwnerSignal(signal);
		const saved = await readApp(store, signal).catch(
			preserveStoreReceiptFailure,
		);
		if (!saved) {
			await form(
				"Check read access to the connected Bitwarden project. Your entries are preserved.",
				{},
				{ heading: "Reconnect to Bitwarden", submit: "Retry read", links: [] },
			);
			continue;
		}
		if (
			submitted &&
			[...saved].some(
				([name, value]) =>
					submitted?.get(name) !== value && stale.get(name) !== value,
			)
		) {
			const choice = await form(
				"A saved entry changed outside this request. Keep the approved values pending or discard them and verify the current store.",
				{
					conflict: {
						type: "string",
						title: "Resolve changes",
						default: "retry",
						oneOf: [
							{ const: "retry", title: "Recheck approved values" },
							{
								const: "reload",
								title: "Discard pending changes and verify the store",
							},
						],
					},
				},
				{ heading: "Bitwarden entries changed", submit: "Continue", links: [] },
			);
			if (choice.conflict === "reload") {
				submitted = undefined;
				pending.clear();
				stale.clear();
				hint = undefined;
				authorization = "unchecked";
				consentForKey = undefined;
				disabled = false;
			}
			continue;
		}
		for (const name of secrets) {
			const value = saved.get(name);
			if (value !== undefined && (rotation === "all" || rotation === name))
				stale.set(name, value);
		}
		rotation = undefined;
		for (const [name, value] of stale)
			if (saved.get(name) !== value) {
				stale.delete(name);
				pending.delete(name);
			}
		for (const [name, value] of saved) {
			if (!secrets.includes(name) || acceptRelaySetupValue(name, value)) {
				if (!stale.has(name)) pending.delete(name);
			} else stale.set(name, value);
		}
		const entries = new Map(saved);
		for (const name of stale.keys()) entries.delete(name);
		for (const [name, value] of pending) entries.set(name, value);
		if (
			!hint &&
			(!entries.has(appId) ||
				!entries.has(signingKey) ||
				secrets.some((name) => !entries.has(name)))
		) {
			const found = await dependencies.lookup(
				target.project,
				signal,
				target.origin,
			);
			checkOwnerSignal(signal);
			if (found && "problem" in found) {
				if (!entries.has(appId) || !entries.has(signingKey)) {
					const actions = githubActions(
						target.project,
						target.repository,
						found.problem === "homepage" ? found : undefined,
					);
					const step = appRecoveryStep(
						found.problem,
						actions,
						found.problem === "homepage" ? target.origin : target.repository,
					);
					await form(step.message, {}, step.recovery);
					continue;
				}
			} else hint = found;
			if (hint && !entries.has(appId)) {
				pending.set(appId, hint.appId);
				entries.set(appId, hint.appId);
			}
		}
		checkOwnerSignal(signal);
		const actions = githubActions(target.project, target.repository, hint);
		const phase = nextAppStep(
			entries,
			hint,
			authorization,
			Boolean(dependencies.access),
		);
		if (
			phase === "identity" ||
			phase === "discover" ||
			(phase === "access" && !hint)
		) {
			const step = appRecoveryStep(
				phase === "identity" ? "identity" : "transient",
				actions,
				target.repository,
			);
			await form(step.message, {}, step.recovery);
			hint = undefined;
			pending.delete(appId);
			authorization = "unchecked";
			continue;
		}
		if (phase === "access" && hint && dependencies.access) {
			const decision = await confirmOwnerAccess(
				hint,
				target.project,
				target.repository,
				signal,
				form,
				dependencies.access,
			);
			if (decision === "rediscover") {
				hint = undefined;
				pending.delete(appId);
				authorization = "unchecked";
				continue;
			}
			disabled = decision === "disabled";
			authorization = decision === "authorized" ? "authorized" : "signed";
			continue;
		}
		const collect = async (names: string[]) => {
			const rotate = names.some((name) => stale.has(name));
			const fallback =
				disabled && names.includes(signingKey)
					? appRecoveryStep("unsupported", actions, target.repository)
					: undefined;
			const answer = fallback
				? await form(
						correction
							? "The signing key was not accepted. Choose a key for this App or enable Device Flow in GitHub and save."
							: fallback.message,
						fields(names),
						{ ...fallback.recovery, alternative: "device" },
					)
				: await form(
						correction
							? "Correct the remaining fields. HoBo kept the other entries."
							: names.includes(signingKey)
								? "Use an existing signing key or generate one under Private keys in GitHub. Keep prior keys until the new deployment is verified."
								: "Use the existing values if available. Generate a client secret or update the webhook secret in GitHub only for missing or invalid entries. Changing a webhook secret affects live deliveries.",
						fields(names),
						{
							heading: rotate
								? "Rotate GitHub credentials"
								: "Restore GitHub credentials",
							submit: "Check credentials",
							links: [actions.manage],
						},
					);
			if (fallback && answer.ownerAccessMethod === "device") {
				authorization = "unchecked";
				disabled = false;
				correction = false;
				return;
			}
			for (const name of names) {
				const input = answer[name];
				const value = isJsonString(input)
					? acceptRelaySetupValue(name, input)
					: undefined;
				if (value && value !== stale.get(name)) pending.set(name, value);
			}
			correction = names.some((name) => !pending.has(name));
		};
		if (phase === "recover") {
			await collect(
				dependencies.access
					? [signingKey]
					: secrets.filter((name) => !entries.has(name)),
			);
			continue;
		}
		const key = entries.get(signingKey);
		const verify = () =>
			dependencies.verify(
				entries,
				signal,
				consentForKey && consentForKey === key
					? { ...target, organizationRunners: true }
					: target,
			);
		let verified = await verify();
		checkOwnerSignal(signal);
		if (verified && "organizationRunnersRequired" in verified) {
			const approval = await form(
				"The installed App for " +
					target.repository +
					" can manage organization runners. No permission change will be requested.",
				{
					runners: {
						type: "boolean",
						title: "Use this GitHub App with runner management access",
					},
				},
			);
			if (approval.runners !== true)
				throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
			consentForKey = key;
			verified = await verify();
		}
		checkOwnerSignal(signal);
		if (!verified || !("installationId" in verified)) {
			const problem =
				verified && "problem" in verified ? verified.problem : "unknown";
			if (problem === "key") {
				if (saved.has(signingKey))
					stale.set(signingKey, saved.get(signingKey) ?? "");
				correction = pending.delete(signingKey);
				continue;
			}
			let settings = actions;
			if (problem === "configuration" && !hint) {
				const found = await dependencies
					.lookup(target.project, signal, target.origin)
					.catch(() => undefined);
				checkOwnerSignal(signal);
				if (
					found &&
					!("problem" in found) &&
					found.appId === entries.get(appId) &&
					(!entries.has(clientId) || found.clientId === entries.get(clientId))
				)
					settings = githubActions(target.project, target.repository, found);
			}
			const step = appRecoveryStep(
				problem,
				settings,
				target.repository,
				target.origin,
			);
			const editable = [...pending.keys()].filter((name) => name !== appId);
			const options = editable.map((name) => ({
				const: name,
				title:
					"Edit " +
					RELAY_SETUP_ENTRIES.find((entry) => entry.name === name)?.title,
			}));
			const reply = await form(
				step.message,
				options.length && (problem === "unknown" || problem === "identity")
					? {
							retryField: {
								type: "string",
								title: "Next step",
								default: "retry",
								oneOf: [{ const: "retry", title: "Check again" }, ...options],
							},
						}
					: {},
				step.recovery,
			);
			if (isJsonString(reply.retryField) && editable.includes(reply.retryField))
				pending.delete(reply.retryField);
			continue;
		}
		const missing = secrets.filter((name) => !entries.has(name));
		if (missing.length) {
			await collect(missing);
			continue;
		}
		if (!saved.has(clientId)) entries.set(clientId, verified.clientId);
		if (entries.size !== GITHUB_APP_CREDENTIAL_KEYS.length)
			throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
		if (!stale.size && saved.size === entries.size)
			return { installationId: verified.installationId, entries };
		const replacements = [...stale.keys()]
			.map(
				(name) =>
					RELAY_SETUP_ENTRIES.find((entry) => entry.name === name)?.title,
			)
			.join(", ");
		const approval = await form(
			"GitHub confirmed the App and installation for " +
				target.repository +
				". " +
				(replacements
					? `Replace these Bitwarden entries: ${replacements}. `
					: "") +
				"Webhook and OAuth secrets still need live verification.",
			{
				save: {
					type: "boolean",
					title: replacements
						? "Replace listed entries and save missing credentials"
						: "Save missing GitHub App entries in Bitwarden",
				},
			},
			{
				heading: "Save verified App settings",
				submit: "Save and verify",
				links: [],
			},
		);
		if (approval.save !== true)
			throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
		checkOwnerSignal(signal);
		submitted = new Map(entries);
		const outcome = await store
			.deposit(
				new Map(
					GITHUB_APP_CREDENTIAL_KEYS.map((name) => [
						name,
						entries.get(name) ?? "",
					]),
				),
				signal,
				stale.size ? new Map(stale) : undefined,
			)
			.then(
				(): DepositOutcome => ({ stored: true }),
				(error): DepositOutcome => {
					preserveStoreReceiptFailure(error);
					return {
						stored: false,
						refusal:
							error instanceof Error ? storeOwnershipRefusal(error) : undefined,
					};
				},
			);
		checkOwnerSignal(signal);
		const after = await readApp(store, signal).catch(
			preserveStoreReceiptFailure,
		);
		checkOwnerSignal(signal);
		if (
			after &&
			GITHUB_APP_CREDENTIAL_KEYS.every(
				(name) => after.get(name) === entries.get(name),
			)
		)
			return { installationId: verified.installationId, entries };
		await form(
			outcome.stored
				? "Readback differed from the approved values. Review the connected store before continuing."
				: outcome.refusal !== undefined
					? `${outcome.refusal} Then recheck to continue.`
					: "Bitwarden could not confirm every entry. Continue to recheck before retrying. Existing entries will be preserved.",
			{},
			{
				heading: "Reconcile Bitwarden",
				submit: "Recheck saved entries",
				links: [],
			},
		);
	}
}
