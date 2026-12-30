import { isDeepStrictEqual } from "node:util";
import {
	type BitwardenBinding,
	parseBitwardenBinding,
} from "@hobo/relay/preflight";
import { SecretStoreBindingRefusal } from "./ci-secret-store.js";
import { isJsonObject } from "./json.js";
import {
	type ProviderHost,
	type ProviderRequirement,
	type ProviderTarget,
	type StoreIdentity,
	withProviderHost,
} from "./mcp-provider-host.js";
import { deliverPaired } from "./owner-device-delivery.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
} from "./owner-device-failure.js";
import {
	type MonitoringChecks,
	type RecoveryMonitoring,
	recoveryMonitor,
} from "./owner-recovery-monitor.js";

export interface RecoveryProviders extends ProviderHost {
	readonly monitoring?: RecoveryMonitoring;
	isIsolated(
		plan: ProviderTarget,
		session: symbol,
		signal: AbortSignal,
	): Promise<boolean>;
}

export type RecoveryReader = {
	providers: RecoveryProviders;
	binding: BitwardenBinding;
};
type Delivery = Parameters<typeof deliverPaired>;

export async function receiptDelivery(
	recovery: RecoveryReader,
	revision: string,
	request: Delivery[0],
	signal: AbortSignal,
	report: Delivery[2],
	check: Delivery[3],
	send: Delivery[5],
	checkFresh?: () => Promise<void>,
	checks?: MonitoringChecks,
) {
	checkOwnerSignal(signal);
	await checkFresh?.();
	checkOwnerSignal(signal);
	const monitor = await recoveryMonitor(
		recovery.providers,
		signal,
		checkFresh,
		checks,
	);
	checkOwnerSignal(signal);
	const answer = await request("elicitation/create", {
		mode: "form",
		ownerFallback: true,
		message: checkFresh
			? "This host has no enrolled store. Use a separate, authorized Bitwarden reader and verify GitHub and Vercel access for this revision. HoBo will not enroll this host or change vault entries."
			: "The previous Bitwarden save has no receipt. HoBo will leave it on hold. Use a separate, authorized Bitwarden reader and verify GitHub and Vercel access for this revision. HoBo will not change vault entries.",
		requestedSchema: {
			type: "object",
			properties: {
				approved: {
					type: "boolean",
					title: monitor
						? `Deploy preview, promote the same build if it qualifies and verify read-only MCP access at ${monitor.origin} through the independent reader`
						: "Use independent connections to deploy preview and promote the same build if it qualifies",
				},
			},
			required: ["approved"],
		},
	});
	checkOwnerSignal(signal);
	if (
		!isJsonObject(answer) ||
		answer.action !== "accept" ||
		!isJsonObject(answer.content) ||
		answer.content.approved !== true
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_CONSENT_DECLINED");
	await checkFresh?.();
	checkOwnerSignal(signal);
	let pinned:
		| {
				session: symbol;
				text: string;
				repository: string;
				identity: StoreIdentity;
		  }
		| undefined;
	let confirm: (() => Promise<void>) | undefined;
	const outcomes = await deliverPaired(
		request,
		signal,
		report,
		check,
		() => !signal.aborted,
		async (target) => {
			confirm = undefined;
			if (target === "preview") pinned = undefined;
			if (target === "production" && !pinned)
				throw new OwnerDeviceFailure("HOBO_OWNER_DELIVERY_UNCERTAIN");
			let validated = false;
			const validate: ProviderRequirement = async (plan, access, active) => {
				const { identity, store, recheck, storeIdentity } = access;
				if (
					plan.provider !== "vercel" ||
					plan.operation !== "deploy" ||
					plan.revisionId !== revision ||
					plan.environment !== target ||
					!identity ||
					!storeIdentity ||
					plan.project !== recovery.binding.vercelProjectName ||
					!access.github ||
					(!access.deployment && !access.credentials) ||
					!recheck ||
					!store?.readBitwardenRelay ||
					!store.pinBitwardenDeployment
				)
					return;
				const session = store.sessionId?.();
				if (
					!session ||
					(monitor && !monitor.matches(plan, session)) ||
					(pinned &&
						(pinned.session !== session ||
							!isDeepStrictEqual(pinned.identity, storeIdentity) ||
							pinned.repository !== plan.repository))
				)
					return;
				const isolated = async () => {
					if (active.aborted || store.sessionId?.() !== session) return false;
					const isolatedSession = await recovery.providers.isIsolated(
						Object.freeze({ ...plan }),
						session,
						active,
					);
					if (isolatedSession !== true || active.aborted) return false;
					await checkFresh?.();
					return !active.aborted && store.sessionId?.() === session;
				};
				if (!(await isolated())) return;
				const text = await store.read();
				if (!text || (pinned && text !== pinned.text)) return;
				const binding = parseBitwardenBinding(text);
				if (
					binding?.environment !== "production" ||
					!isDeepStrictEqual(binding, recovery.binding) ||
					binding.vercelTeamId !== identity.team ||
					binding.vercelProjectId !== identity.projectId ||
					binding.vercelProjectName !== identity.project
				)
					return;
				const sameStore = async () =>
					(await isolated()) &&
					(await store.read()) === text &&
					store.sessionId?.() === session &&
					!active.aborted;
				const current = async () => {
					if (active.aborted || store.sessionId?.() !== session) return false;
					await check();
					return !active.aborted && (await recheck()) && (await sameStore());
				};
				if (!(await current())) return;
				pinned ??= {
					session,
					text,
					repository: plan.repository,
					identity: storeIdentity,
				};
				validated = true;
				if (monitor && target === "production") {
					const approved = Object.freeze({ ...plan });
					confirm = () =>
						monitor.verify(
							approved,
							session,
							text,
							revision,
							check,
							request,
							report,
						);
				}
				const requireCurrent = async () => {
					if (!(await sameStore()))
						throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
				};
				const read = store.readBitwardenRelay.bind(store);
				const pin = store.pinBitwardenDeployment.bind(store);
				return {
					...access,
					recheck: () => current().catch(() => false),
					store: {
						sessionId: () =>
							!active.aborted && store.sessionId?.() === session
								? session
								: undefined,
						async read() {
							if (!(await sameStore().catch(() => false)))
								throw new SecretStoreBindingRefusal(
									"HOBO_OWNER_INDEPENDENT_UNAVAILABLE",
									"Recheck the approved reader.",
								);
							return text;
						},
						async readBitwardenRelay() {
							await requireCurrent();
							const data = await read();
							await requireCurrent();
							return data;
						},
						async pinBitwardenDeployment(projection, id, phase) {
							if (!isDeepStrictEqual(projection, binding))
								throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
							if (phase !== "revoke") await requireCurrent();
							else if (store.sessionId?.() !== session)
								throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
							return pin(projection, id, phase);
						},
						async write() {
							throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
						},
					},
				};
			};
			const reply = await withProviderHost(
				recovery.providers,
				request,
				signal,
				() => send(target),
				validate,
			);
			checkOwnerSignal(signal);
			await checkFresh?.();
			checkOwnerSignal(signal);
			if (!validated && reply.ok)
				throw new OwnerDeviceFailure("HOBO_OWNER_DELIVERY_UNCERTAIN");
			if (
				[
					"HOBO_PROVIDER_UNAVAILABLE",
					"HOBO_PROVIDER_TARGET_MISMATCH",
					"HOBO_PROVIDER_DECLINED",
				].includes(reply.code) &&
				!reply.ok
			)
				return { ...reply, code: "HOBO_OWNER_INDEPENDENT_UNAVAILABLE" };
			return reply;
		},
	);
	if (monitor) {
		try {
			if (!confirm) throw new OwnerDeviceFailure("HOBO_OWNER_MCP_UNVERIFIED");
			await confirm();
		} catch (error) {
			report("refused", "HOBO_OWNER_MCP_UNVERIFIED");
			throw error;
		}
	}
	return outcomes;
}
