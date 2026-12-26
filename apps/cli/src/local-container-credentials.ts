import { createHmac } from "node:crypto";
import type { JsonObject } from "./json.js";

const refusals = {
	store_unavailable: {
		code: "HOBO_LOCAL_STORE_UNAVAILABLE",
		explain: () =>
			"The CD owner store could not be opened. No service was started and no entry was changed",
		remediation: [
			"Fix the cause, then run `hobo up` in a terminal and sign in to the CD owner store.",
			"If no store is chosen for this project, choose one with HoBo MCP's choose_secret_store.",
		],
	},
	setup_unfinished: {
		code: "HOBO_LOCAL_SETUP_UNFINISHED",
		explain: (entries: string) =>
			`Setup is unfinished. The CD owner store did not return a usable value for ${entries}. No service was started`,
		remediation: [
			"Check the CD owner store, then run `hobo up` again. HoBo reuses every entry it already saved.",
			"Restore the original value of a damaged entry. Remove one only if this Bindle has never stored data.",
		],
	},
	restore_required: {
		code: "HOBO_LOCAL_RESTORE_REQUIRED",
		explain: (entries: string) =>
			`This Bindle is already set up, but the CD owner store has no usable value for ${entries}. No service was started and no entry was changed`,
		remediation: [
			"Connect the CD owner store that this Bindle was first deployed with.",
			"Restore the original entries from the store's history or your backup, then run `hobo up` again. New values cannot read the stored data.",
		],
	},
	restore_unfinished: {
		code: "HOBO_LOCAL_RESTORE_UNFINISHED",
		explain: (_entries: string) =>
			"A restore of this Bindle did not finish. No service was started",
		remediation: [
			"Run the same restore again. It removes what the interrupted restore left behind and starts from the backup.",
		],
	},
	removal_unfinished: {
		code: "HOBO_LOCAL_REMOVAL_UNFINISHED",
		explain: (_entries: string) =>
			"A confirmed deletion of this Bindle did not finish, and some of its data can already be gone. No service was started",
		remediation: [
			"Run `hobo down --delete` to delete what is left, then run `hobo up` for a new installation.",
		],
	},
	restored_elsewhere: {
		code: "HOBO_LOCAL_RESTORED_ELSEWHERE",
		explain: (entries: string) =>
			`This Bindle was restored to another place, and only that copy may run. The CD owner store records it in ${entries}. No service was started`,
		remediation: [
			"Use the restored copy, or restore a backup of it here.",
			"To return to the original, stop every restored copy first. Then remove that entry from the CD owner store and run `hobo up` in the original project.",
		],
	},
	access_missing: {
		code: "HOBO_LOCAL_ACCESS_MISSING",
		explain: (entries: string) =>
			`The CD owner store has no usable value for the access credential ${entries}. No service was started and no entry was changed`,
		remediation: [
			"Check that this is the CD owner store the Bindle was first deployed with.",
			"Restore the entry and run `hobo up`, or run `hobo up --rotate-access` to create a new one. Stored data is kept.",
		],
	},
	access_unconfirmed: {
		code: "HOBO_LOCAL_ACCESS_UNCONFIRMED",
		explain: (entries: string) =>
			`The CD owner store did not confirm the new value of ${entries}. Running services were not restarted`,
		remediation: [
			"Check the CD owner store, then run `hobo up` to apply the value it holds. Add `--anonymous` if a temporary deployment has stopped.",
		],
	},
	access_unapplied: {
		code: "HOBO_LOCAL_ACCESS_UNAPPLIED",
		explain: (entries: string) =>
			`The CD owner store holds a new value for ${entries}, but the services did not start with it`,
		remediation: [
			"Fix the cause, then run `hobo up` to apply the saved value. You do not need to replace it again.",
			"Add `--anonymous` if the deployment was temporary. Its expiry ended with the old services.",
		],
	},
} as const;

export class LocalCredentialRefusal extends Error {
	constructor(
		readonly status: keyof typeof refusals,
		readonly entries: readonly string[],
		reason?: string,
	) {
		const explanation = refusals[status].explain(entries.join(", "));
		super(reason ? `${explanation}. ${reason}` : explanation);
	}

	refusal() {
		const { code, remediation } = refusals[this.status];
		return {
			ok: false,
			status: this.status,
			code,
			message: `hobo up: ${this.message.replace(/\.$/u, "")}.`,
			remediation: [...remediation],
			data: { command: "up", entries: [...this.entries] },
		};
	}
}

export function credentialProofs(
	controlToken: string,
	secrets: Readonly<Record<string, string>>,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(secrets).map(([key, value]) => [
			key,
			createHmac("sha256", controlToken)
				.update(JSON.stringify([key, value]))
				.digest("hex"),
		]),
	);
}

export function changedCredentials(
	expected: Readonly<Record<string, string>>,
	reported: JsonObject,
): string[] {
	const held = new Map(Object.entries(reported));
	return Object.entries(expected).flatMap(([key, proof]) =>
		held.get(key) === proof ? [] : [key],
	);
}
