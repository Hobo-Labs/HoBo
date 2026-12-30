import {
	awaitVercelDeviceToken,
	startVercelDeviceGrant,
	VercelDeviceError,
	vercelDeviceTeam,
} from "@hobo/cd";
import {
	bitwardenWriteRefused,
	storeOwnershipRefusal,
	VERCEL_DEPLOY_ENTRIES,
} from "@hobo/ci-cli";
import {
	createVercelClient,
	VercelApiError,
} from "@hobo/cloud-vercel/deployment-client";
import { constantTimeEqual } from "@hobo/core/constant-time";
import {
	type BitwardenBinding,
	parseBitwardenBinding,
} from "@hobo/relay/preflight";
import type { ClientRequest } from "./mcp-store-choice.js";
import { ownerAppForm } from "./owner-app-steps.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
	preserveStoreReceiptFailure,
} from "./owner-device-failure.js";
import {
	type RelaySetupStore,
	RelayWriteRefused,
} from "./owner-relay-store.js";

const device = "https://vercel.com/oauth/device";
const key = VERCEL_DEPLOY_ENTRIES.token;

async function projectAccess(token: string, binding: BitwardenBinding) {
	if (!/^[!-~]{8,4096}$/u.test(token)) return false;
	try {
		const project = await createVercelClient({
			token,
			teamId: binding.vercelTeamId,
		}).readProject(binding.vercelProjectName);
		if (project.id === binding.vercelProjectId) return true;
	} catch (error) {
		if (error instanceof VercelApiError && [401, 403].includes(error.status))
			return false;
		throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
	}
	throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
}

const provider = {
	start: startVercelDeviceGrant,
	poll: awaitVercelDeviceToken,
	team: vercelDeviceTeam,
	projectAccess,
	now: Date.now,
};

async function verifyApproval(
	api: typeof provider,
	token: string,
	binding: BitwardenBinding,
	signal: AbortSignal,
) {
	try {
		const team = await api.team(token, binding.vercelTeamId);
		checkOwnerSignal(signal);
		if (team !== binding.vercelTeamId) return "refused";
		return (await api.projectAccess(token, binding)) ? "verified" : "refused";
	} catch (error) {
		checkOwnerSignal(signal);
		if (
			error instanceof VercelDeviceError &&
			error.code === "HOBO_CD_VERCEL_TEAM_AMBIGUOUS"
		)
			return "refused";
		if (
			(error instanceof VercelDeviceError &&
				error.code === "HOBO_CD_VERCEL_DEVICE_FAILED") ||
			(error instanceof OwnerDeviceFailure &&
				error.code === "HOBO_OWNER_PREFLIGHT_FAILED")
		)
			return "unverified";
		throw error;
	}
}

export async function recoverOwnerVercel(
	setup: { binding: BitwardenBinding; store: RelaySetupStore },
	project: string,
	request: ClientRequest,
	signal: AbortSignal,
	check: () => Promise<void>,
	api = provider,
) {
	const binding = parseBitwardenBinding(JSON.stringify(setup.binding));
	if (
		binding?.environment !== "production" ||
		binding.vercelProjectName !== project
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
	const { store } = setup;
	const form = ownerAppForm(request, signal);
	const target = `${binding.vercelTeamSlug} / ${project}`;
	const prompts = {
		vercel: `HoBo could not verify access to ${target}. Your Vercel approval is still here. Recheck the team and project before saving it in Bitwarden.`,
		changed:
			"The deployment entry changed. HoBo left it untouched. Check the entry in Bitwarden or cancel setup.",
		unavailable:
			"HoBo could not confirm Bitwarden and Vercel access. Check the connection before saving again.",
		refused:
			"Bitwarden refused the save. Check that HoBo can manage the Vercel entry. Your approval is still here. Recheck access and save again if the entry is unchanged.",
	};
	let reason = "Vercel access is missing or was refused.";
	for (;;) {
		checkOwnerSignal(signal);
		const previous = await store.read(key, signal).catch((error) => {
			preserveStoreReceiptFailure(error);
			throw error;
		});
		if (previous && (await api.projectAccess(previous, binding))) {
			checkOwnerSignal(signal);
			return;
		}
		try {
			await store.checkWritable?.(key, signal);
		} catch (error) {
			checkOwnerSignal(signal);
			preserveStoreReceiptFailure(error instanceof Error ? error : undefined);
			const unowned =
				error instanceof Error && storeOwnershipRefusal(error) !== undefined;
			await form(
				unowned
					? "Bitwarden contains a Vercel credential that HoBo does not manage. Check the existing entry before granting HoBo ownership or renaming it in Bitwarden. No device code was requested."
					: "HoBo could not check access to the deployment entry in Bitwarden. Recheck the connected store before approving Vercel. No device code was requested.",
				{},
				{
					heading: unowned
						? "Check Bitwarden ownership"
						: "Check Bitwarden access",
					submit: "Recheck access",
					links: [],
				},
			);
			await check();
			continue;
		}
		const restore = {
			heading: "Restore Vercel access",
			submit: "Start device approval",
			links: [],
		};
		const choice = await form(
			reason +
				(previous
					? " If you restored permissions, recheck saved access without a new code."
					: "") +
				` Device approval for ${target} can replace the shared HoBo CD credential in Bitwarden after HoBo verifies project access.`,
			{},
			previous ? { ...restore, alternative: "recheck" } : restore,
		);
		await check();
		checkOwnerSignal(signal);
		if (choice.ownerAccessMethod === "recheck") continue;
		let token: string;
		try {
			const grant = await api.start({});
			const expires = api.now() + grant.expiresInSeconds * 1000;
			if (
				!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u.test(grant.code) ||
				grant.link.split("?")[0] !== device
			)
				throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
			await form(
				"Confirm this code for " +
					target +
					" on Vercel. The client may appear as Vercel CLI. Return here after approving.",
				{},
				{
					heading: "Approve Vercel access",
					submit: "Check approval",
					autocheck: true,
					code: grant.code,
					links: [{ label: "Approve on Vercel", href: device }],
				},
			);
			const remaining = Math.floor((expires - api.now()) / 1000);
			if (remaining < 1)
				throw new VercelDeviceError("HOBO_CD_VERCEL_DEVICE_EXPIRED", "Expired");
			({ token } = await api.poll(
				{ ...grant, expiresInSeconds: remaining },
				{ signal },
			));
			checkOwnerSignal(signal);
		} catch (error) {
			checkOwnerSignal(signal);
			if (!(error instanceof VercelDeviceError)) throw error;
			reason =
				error.code === "HOBO_CD_VERCEL_DEVICE_EXPIRED"
					? "The approval code expired."
					: error.code === "HOBO_CD_VERCEL_DEVICE_DENIED"
						? "Vercel approval was declined."
						: "Vercel could not complete device approval.";
			continue;
		}
		const approval = await verifyApproval(api, token, binding, signal);
		checkOwnerSignal(signal);
		if (approval === "refused") {
			reason = "The approved account cannot reach this project.";
			continue;
		}
		await check();
		checkOwnerSignal(signal);
		let retry: keyof typeof prompts | undefined =
			approval === "unverified" ? "vercel" : undefined;
		let outcome: "saved" | "verify" | "renew" = "verify";
		for (;;) {
			if (retry) {
				const retryChoice = await form(
					prompts[retry],
					{},
					retry === "vercel"
						? {
								heading: "Check Vercel access",
								alternative: "options",
								submit: "Recheck and save",
								links: [],
							}
						: {
								heading: "Check Bitwarden access",
								submit: "Recheck and save",
								links: [],
							},
				);
				await check();
				checkOwnerSignal(signal);
				if (retryChoice.ownerAccessMethod === "options") {
					reason = "The unverified approval was set aside.";
					outcome = "renew";
					break;
				}
				try {
					const current = await store.read(key, signal);
					checkOwnerSignal(signal);
					if (
						current === undefined || previous === undefined
							? current !== previous
							: !constantTimeEqual(current, previous)
					) {
						retry = "changed";
						continue;
					}

					await store.checkWritable?.(key, signal);
					checkOwnerSignal(signal);
					const verified = await verifyApproval(api, token, binding, signal);
					checkOwnerSignal(signal);
					if (verified === "unverified") {
						retry = "vercel";
						continue;
					}
					if (verified === "refused") {
						reason =
							"The existing approval no longer grants access to this Vercel project.";
						outcome = "renew";
						break;
					}
				} catch (error) {
					checkOwnerSignal(signal);
					preserveStoreReceiptFailure(
						error instanceof Error ? error : undefined,
					);
					if (error instanceof OwnerDeviceFailure) throw error;
					retry = "unavailable";
					continue;
				}
				await check();
				checkOwnerSignal(signal);
			}
			try {
				await store.deposit(
					new Map([[key, token]]),
					signal,
					previous === undefined ? undefined : new Map([[key, previous]]),
				);
				outcome = "saved";
				break;
			} catch (error) {
				checkOwnerSignal(signal);
				preserveStoreReceiptFailure(error instanceof Error ? error : undefined);
				if (
					!store.checkWritable ||
					(!(error instanceof RelayWriteRefused) &&
						(!(error instanceof Error) || !bitwardenWriteRefused(error)))
				)
					break;
				retry = "refused";
			}
		}
		checkOwnerSignal(signal);
		if (outcome === "renew") continue;
		if (outcome === "verify") {
			for (;;) {
				await check();
				checkOwnerSignal(signal);
				const observed = await store
					.read(key, signal)
					.catch(preserveStoreReceiptFailure);
				checkOwnerSignal(signal);
				if (
					observed !== undefined &&
					constantTimeEqual(observed, token) &&
					(await api
						.projectAccess(observed, binding)
						.catch(preserveStoreReceiptFailure))
				) {
					await check();
					checkOwnerSignal(signal);
					return;
				}
				checkOwnerSignal(signal);
				await form(
					"Vercel approved access. HoBo could not confirm the save in Bitwarden. Recheck reads the original entry without another approval or write. Cancel to leave setup.",
					{},
					{
						heading: "Verify the Bitwarden save",
						submit: "Recheck saved access",
						links: [],
					},
				);
			}
		}
		await form(
			"Vercel access for " +
				target +
				" was verified and saved. Continue with the remaining checks for the approved delivery.",
			{},
			{ heading: "Vercel connected", submit: "Continue setup", links: [] },
		);
		return;
	}
}
