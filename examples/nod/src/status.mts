import { homedir } from "node:os";
import { join } from "node:path";

import { nodPort, ready } from "./ingress.mts";
import { type ServedAddress, servedAddress } from "./public-address.mts";
import { checkAddress } from "./public-check.mts";

export const installedAddress = () =>
	servedAddress(process.env.HOBO_HOME ?? join(homedir(), ".hobo"));

export async function localNodStatus(
	port = nodPort,
	address?: ServedAddress,
	checkPublic = checkAddress,
) {
	const observedAt = new Date().toISOString();
	const origin = address && `https://${address.host}`;
	const [signInChallenge, open] = await Promise.all([
		ready(port, origin).catch(() => undefined),
		address && checkPublic(address),
	]);
	return {
		observedAt,
		ownerAccess: "unverified",
		model: "unverified",
		...(signInChallenge === undefined
			? {
					status: "unknown",
					reason: "host-not-reachable",
					next: "Check whether the local installation is running, then check status again.",
				}
			: signInChallenge
				? open && !open.ready
					? {
							status: "degraded",
							reason: "public-address-not-ready",
							next: open.reason,
						}
					: {
							status: "ready-for-sign-in",
							reason: "sign-in-challenge",
							next: `Open Nod ${origin ? `at ${origin}` : "on this computer"} and sign in through its own interface.`,
						}
				: {
						status: "degraded",
						reason: "unexpected-session-response",
						next: "Check the startup and health instructions for the local Nod service.",
					}),
	} as const;
}

if (import.meta.main) {
	const report = await localNodStatus(nodPort, await installedAddress());
	console.log(`Nod local status: ${report.status} (${report.reason})`);
	console.log(`Observed: ${report.observedAt}`);
	console.log(`Sign-in and model connection: ${report.ownerAccess}`);
	console.log(report.next);
}
