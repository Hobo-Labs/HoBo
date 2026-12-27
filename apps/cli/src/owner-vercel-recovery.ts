import {
	awaitVercelDeviceToken,
	startVercelDeviceGrant,
	VercelDeviceError,
	vercelDeviceTeam,
} from "@hobo/cd";
import { storeOwnershipRefusal, VERCEL_DEPLOY_ENTRIES } from "@hobo/ci";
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
} from "./owner-device-failure.js";
import type { RelaySetupStore } from "./owner-relay-store.js";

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
		const previous = await store.read(key, signal);
		if (previous && (await api.projectAccess(previous, binding))) {
			checkOwnerSignal(signal);
			return;
		}
		try {
			await store.checkWritable?.(key, signal);
		} catch (error) {
			checkOwnerSignal(signal);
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
		try {
			await store.deposit(
				new Map([[key, token]]),
				signal,
				previous === undefined ? undefined : new Map([[key, previous]]),
			);
		} catch {
			checkOwnerSignal(signal);
			await check();
			const observed = await store.read(key, signal).catch(() => undefined);
			checkOwnerSignal(signal);
			if (
				observed !== undefined &&
				constantTimeEqual(observed, token) &&
				(await api.projectAccess(observed, binding))
			) {
				await check();
				checkOwnerSignal(signal);
				return;
			}
			await form(
				"Vercel approved access. HoBo could not confirm the save in Bitwarden. Recheck the connected store before starting a new approval. HoBo will not repeat the write.",
				{},
				{
					heading: "Review Bitwarden access",
					submit: "Recheck saved access",
					links: [],
				},
			);
			continue;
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
