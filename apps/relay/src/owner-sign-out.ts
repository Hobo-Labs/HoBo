import { randomUUID } from "node:crypto";
import { fromJsonString, toJsonString } from "@bufbuild/protobuf";
import { ControlCredentialsSchema } from "@hobo/ci-core";
import {
	RelayOwnerSignOutError,
	type RelayOwnerSignOutEverywhere,
	RelaySetupWriteError,
	type RelaySetupWriter,
} from "@hobo/ci-gh-actions";
import { RELAY_TTL, relayCacheKeys } from "@hobo/ci-gh-actions/relay-cache";
import {
	acquireEphemeralLock,
	type EphemeralStatePort,
	releaseEphemeralLock,
} from "@hobo/core";

const CONTROL_TOKENS = "HOBO_CI_CONTROL_TOKENS_JSON";

export type RelayOwnerSignOutOptions = Readonly<{
	state: EphemeralStatePort;
	environment: string;
	read: () => Promise<Readonly<Record<string, string>>>;
	write: RelaySetupWriter;
	invalidate: () => void;
	now: () => number;
}>;

function unavailable(): never {
	throw new RelayOwnerSignOutError("store_unavailable");
}

export function createRelayOwnerSignOut(
	options: RelayOwnerSignOutOptions,
): RelayOwnerSignOutEverywhere {
	const keys = relayCacheKeys(options.environment);
	return async (account, writer) => {
		const lock = await acquireEphemeralLock(
			options.state,
			keys.ownerSignOutLock(account.accountId),
			randomUUID(),
			RELAY_TTL.ownerSignOutLock,
		).catch(unavailable);
		if (lock === undefined) unavailable();
		try {
			const entries = await options.read().catch(unavailable);
			const json = entries[CONTROL_TOKENS] ?? unavailable();
			const document = fromJsonString(ControlCredentialsSchema, json);
			const owned = document.tokens.filter(
				(credential) => credential.accountId === account.accountId,
			);
			if (owned.length === 0) unavailable();
			const sessionsIssuedBeforeMs = Math.max(
				options.now() + 1,
				...owned.map((credential) => credential.sessionsIssuedBeforeMs),
			);
			for (const credential of owned)
				credential.sessionsIssuedBeforeMs = sessionsIssuedBeforeMs;
			const written = toJsonString(ControlCredentialsSchema, document);
			try {
				await options.write(writer, new Map([[CONTROL_TOKENS, written]]));
			} catch (error) {
				if (
					!(error instanceof RelaySetupWriteError) ||
					error.written.includes(CONTROL_TOKENS) ||
					("uncertainEntry" in error && error.uncertainEntry === CONTROL_TOKENS)
				)
					options.invalidate();
				const code =
					error instanceof RelaySetupWriteError ? error.code : undefined;
				throw new RelayOwnerSignOutError(
					code === "writer-refused"
						? "writer_refused"
						: code === "ownership-unproven"
							? "ownership_unproven"
							: "store_unavailable",
				);
			}
			options.invalidate();
			return sessionsIssuedBeforeMs;
		} finally {
			await releaseEphemeralLock(options.state, lock).catch(() => false);
		}
	};
}
