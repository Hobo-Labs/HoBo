import { Writable } from "node:stream";
import { applyEgressToProcess, machineRunner, whichOnPath } from "@hobo/ci";
import { ownerForFamily } from "./cli.js";
import { composeHoboMcp } from "./mcp-serve.js";
import type { takeOwnerBitwardenKey } from "./owner-bitwarden-bootstrap.js";
import { createOwnerDevice } from "./owner-device.js";
import { preflightRelay } from "./owner-device-delivery.js";
import { OwnerDeviceFailure, ownerFailure } from "./owner-device-failure.js";
import {
	runPairedOperations,
	verifyCheckout,
} from "./owner-device-operations.js";
import { ownerChannelSignIn } from "./owner-store-session.js";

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
			let mcp: ReturnType<typeof composeHoboMcp> | undefined;
			const output = new Writable({
				write(_part, _enc, done) {
					done();
				},
			});
			try {
				if (!(await device.paired) || !device.active())
					throw new OwnerDeviceFailure("HOBO_OWNER_PAIRING_CLOSED");
				report("paired");
				mcp = composeHoboMcp({
					output,
					projectDir: cwd,
					remote: true,
					ephemeralOwner: true,
					ownerSignIn: async (input) => {
						if (!mcp || input.cwd !== cwd || input.family !== "ci")
							throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
						const owner = ownerForFamily(mcp.owner, "ci", cwd);
						const settings = owner?.storeSettings;
						if (!owner || !settings)
							throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
						const values = await settings.read();
						report("consent");
						await account.connect(values, device.request, input.vault, () => {
							settings.assertCurrent?.();
							if (!device.active())
								throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CLOSED");
						});
						report("authorizing");
						const result = await ownerChannelSignIn({
							owner,
							env: {},
							deps: {
								runCommand: machineRunner(),
								which: (bin) => whichOnPath(bin),
							},
						})(input);
						if (result.kind === "refused") report("refused", result.code);
						return result;
					},
				});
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
