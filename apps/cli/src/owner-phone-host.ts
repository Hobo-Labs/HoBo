import { realpathSync } from "node:fs";
import { Writable } from "node:stream";
import {
	applyEgressToProcess,
	StoreOperationUncertainError,
	scopeForOwnerProject,
} from "@hobo/ci-cli";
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
import { ownerWriteGuard } from "./owner-write-guard.js";

function checkPhoneStore(cwd: string) {
	const project = realpathSync(cwd);
	ownerWriteGuard(scopeForOwnerProject("ci", project), project).assertClear();
}
const uncertain = "HOBO_CI_STORE_OPERATION_UNCERTAIN";
export async function preparePhoneOwner(
	cwd: string,
	revision: string,
	account: ReturnType<typeof takeOwnerBitwardenKey>,
	report: (stage: string, code?: string) => void,
) {
	const verify = () => verifyCheckout(cwd, revision);
	const check = async () => {
		await verify();
		try {
			checkPhoneStore(cwd);
		} catch (error) {
			if (error instanceof StoreOperationUncertainError)
				report("refused", uncertain);
			throw error;
		}
	};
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
			let terminal: string | undefined;
			const progress = (status: string, code?: string) => {
				if (status === "refused" || status === "failed") terminal = code;
				device.progress(`HoBo · ${status}${code ? ` · ${code}` : ""}`);
				report(status, code);
			};
			const output = new Writable({
				write(_part, _enc, done) {
					done();
				},
			});
			try {
				if (!(await device.paired) || !device.active())
					throw new OwnerDeviceFailure("HOBO_OWNER_PAIRING_CLOSED");
				report("paired");
				checkPhoneStore(cwd);
				report("consent");
				const key = await account.review(device.request, device.signal, false);
				await verify();
				checkPhoneStore(cwd);
				mcp = bitwardenSetup(cwd, output, key);
				report("authorizing");
				await openReviewedBitwarden(
					mcp,
					cwd,
					device.request,
					device.signal,
					(status, code) => {
						if (status === "refused") checkPhoneStore(cwd);
						progress(status, code);
					},
					key.settings,
				);
				await runPairedOperations(
					mcp,
					{ cwd, family: "ci" },
					device.request,
					device.signal,
					revision,
					progress,
					verify,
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
				if (error instanceof StoreOperationUncertainError)
					progress("refused", uncertain);
				device.progress("Stopped");
				report(
					"stopped",
					terminal ??
						ownerFailure(
							error instanceof Error ? error : undefined,
							"HOBO_OWNER_OPERATION_FAILED",
						).code,
				);
			} finally {
				account.clear();
				try {
					await mcp?.close();
				} finally {
					output.destroy();
					clearInterval(deadline);
					setTimeout(() => device.close(), terminal ? 60_000 : 2500).unref();
				}
			}
		};
		void run();
		return device;
	};
}
