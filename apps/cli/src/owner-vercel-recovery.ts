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
	}
	throw new OwnerDeviceFailure("HOBO_OWNER_PREFLIGHT_FAILED");
}

const provider = {
	start: startVercelDeviceGrant,
	poll: awaitVercelDeviceToken,
	team: vercelDeviceTeam,
	projectAccess,
	now: Date.now,
};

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
		const target = `${binding.vercelTeamSlug} / ${project}`;
		await form(
			reason +
				" Approve " +
				target +
				" in Vercel. HoBo will check project access before saving the deployment credential in your connected Bitwarden store. This can replace your shared HoBo CD credential.",
			{},
			{
				heading: "Restore Vercel access",
				submit: "Start device approval",
				links: [],
			},
		);
		await check();
		checkOwnerSignal(signal);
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
			if (
				(await api.team(token, binding.vercelTeamId)) !==
					binding.vercelTeamId ||
				!(await api.projectAccess(token, binding))
			) {
				reason = "The approved account cannot reach this project.";
				continue;
			}
		} catch (error) {
			checkOwnerSignal(signal);
			if (!(error instanceof VercelDeviceError)) throw error;
			reason =
				error.code === "HOBO_CD_VERCEL_DEVICE_EXPIRED"
					? "The approval code expired."
					: error.code === "HOBO_CD_VERCEL_DEVICE_DENIED"
						? "Vercel approval was declined."
						: "Vercel could not verify team access.";
			continue;
		}
		await check();
		checkOwnerSignal(signal);
		let retry: string | undefined;
		let outcome: "saved" | "verify" | "renew" = "verify";
		for (;;) {
			if (retry) {
				await form(
					retry,
					{},
					{
						heading: "Check Bitwarden access",
						submit: "Recheck and save",
						links: [],
					},
				);
				await check();
				checkOwnerSignal(signal);
				try {
					const current = await store.read(key, signal);
					checkOwnerSignal(signal);
					if (
						current === undefined || previous === undefined
							? current !== previous
							: !constantTimeEqual(current, previous)
					) {
						retry =
							"The deployment entry changed. HoBo left it untouched. Check the entry in Bitwarden or cancel setup.";
						continue;
					}

					await store.checkWritable?.(key, signal);
					checkOwnerSignal(signal);
					if (
						(await api.team(token, binding.vercelTeamId)) !==
							binding.vercelTeamId ||
						!(await api.projectAccess(token, binding))
					) {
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
					retry =
						"HoBo could not confirm Bitwarden and Vercel access. Check the connection before saving again.";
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
				retry =
					"Bitwarden refused the save. Check that HoBo can manage the Vercel entry. Your approval is still here. Recheck access and save again if the entry is unchanged.";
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
