import { Writable } from "node:stream";
import { applyEgressToProcess } from "@hobo/ci";
import type { takeOwnerBitwardenKey } from "./owner-bitwarden-bootstrap.js";
import { createOwnerDevice } from "./owner-device.js";
import { preflightRelay } from "./owner-device-delivery.js";
import { OwnerDeviceFailure, ownerFailure } from "./owner-device-failure.js";
import {
	bitwardenSetup,
	openReviewedBitwarden,
	runPairedOperations,
	verifyCheckout,
} from "./owner-device-operations.js";

export async function preparePhoneOwner(
	cwd: string,
	revision: string,
	account: ReturnType<typeof takeOwnerBitwardenKey>,
	report: (stage: string, code?: string) => void,
) {
	const check = () => verifyCheckout(cwd, revision);
	await check();
	await preflightRelay(cwd, revision);
	applyEgressToProcess(process.env);
	return async () => {
		await check();
		const device = createOwnerDevice(
			[
				"HoBo CI relay · hobo-ci.vercel.app",
				"Vercel preview → production",
				`Hobo-Labs/HoBo · main @ ${revision}`,
				"Use your supplied Bitwarden key on the managed host only after you confirm the region.",
			].join("\n"),
		);
		const deadline = setInterval(() => device.active(), 1000);
		const run = async () => {
			let mcp: ReturnType<typeof bitwardenSetup> | undefined;
			const output = new Writable({
				write(_part, _enc, done) {
					done();
				},
			});
			try {
				if (!(await device.paired) || !device.active())
					throw new OwnerDeviceFailure("HOBO_OWNER_PAIRING_CLOSED");
				report("paired");
				report("consent");
				const key = await account.review(device.request, device.signal, false);
				await check();
				mcp = bitwardenSetup(cwd, output, key);
				report("authorizing");
				await openReviewedBitwarden(
					mcp,
					cwd,
					device.request,
					device.signal,
					report,
					key.settings,
				);
				await runPairedOperations(
					mcp,
					{ cwd, family: "ci" },
					device.request,
					device.signal,
					revision,
					(status, code) => {
						device.progress(`HoBo · ${status}${code ? ` · ${code}` : ""}`);
						report(status, code);
					},
					check,
					"ephemeral",
				);
				report("verified");
				await device.request("elicitation/create", {
					mode: "form",
					finished: true,
					message:
						"Preview and production qualified. End the session when you are done.",
					requestedSchema: { type: "object", properties: {} },
				});
				device.progress("Completed");
			} catch (error) {
				device.progress("Stopped");
				report(
					"stopped",
					ownerFailure(
						error instanceof Error ? error : undefined,
						"HOBO_OWNER_OPERATION_FAILED",
					).code,
				);
			} finally {
				account.clear();
				await mcp?.close();
				output.destroy();
				clearInterval(deadline);
				setTimeout(() => device.close(), 2500);
			}
		};
		void run();
		return device;
	};
}
