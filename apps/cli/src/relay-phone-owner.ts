import { randomInt } from "node:crypto";
import { request } from "node:http";
import { ownerFailure } from "./owner-device-failure.js";
import { runOwnerDevice } from "./owner-device-session.js";
import type { PhoneSession } from "./relay-phone.js";

function transport(
	port: number,
	origin: string,
	signal: AbortSignal,
): PhoneSession["exchange"] {
	return (packet) =>
		new Promise((resolve, reject) => {
			const req = request(
				{
					hostname: "127.0.0.1",
					port,
					path: "/exchange",
					method: "POST",
					signal,
					timeout: 5500,
					agent: false,
					headers: {
						host: new URL(origin).host,
						origin,
						"content-type": "application/json",
						"content-length": packet.length,
					},
				},
				(response) => {
					let body = "";
					response.setEncoding("utf8");
					response.on("error", reject);
					response.on("data", (chunk) => {
						body += chunk;
					});
					response.on("end", () =>
						resolve({ status: response.statusCode ?? 503, body }),
					);
				},
			);
			req.on("error", reject);
			req.on("timeout", () => req.destroy(new Error("HoBo did not reply")));
			req.end(packet);
		});
}
export function openPhoneOwner(
	{
		origin,
		revision,
		cwd,
		signal,
		report,
	}: {
		origin: string;
		revision: string;
		cwd: string;
		signal: AbortSignal;
		report: (status: string, code?: string) => void;
	},
	run = runOwnerDevice,
) {
	const port = randomInt(49152, 65536);
	return new Promise<PhoneSession | undefined>((resolve) => {
		void run({
			origin,
			port,
			revision,
			cwd,
			signal,
			report,
			privatePreview: true,
			storePolicy: "ephemeral",
			announce(notice) {
				const url = new URL(notice.verificationUri);
				if (url.origin !== origin) throw Error("Unexpected owner origin");
				report("pairing");
				resolve({
					path: url.pathname,
					expires: notice.expiresAt,
					code: notice.userCode,
					exchange: transport(port, origin, signal),
				});
			},
		})
			.then((receipts) => {
				if (
					receipts.length === 2 &&
					receipts.every((item) => item.ok && item.code === "HOBO_CI_DEPLOYED")
				)
					report("verified");
				else report("reconcile");
			})
			.catch((error) => {
				report(
					"stopped",
					ownerFailure(
						error instanceof Error ? error : undefined,
						"HOBO_OWNER_OPERATION_FAILED",
					).code,
				);
			})
			.finally(() => resolve(undefined));
	});
}
