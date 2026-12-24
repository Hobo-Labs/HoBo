import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

import { OpenSesameAdapterError } from "./errors.js";
import { isJsonObject, isJsonString, parseJsonValue } from "./json.js";

const runHelper = promisify(execFile);

const RENEW_BEFORE_EXPIRY_MS = 5 * 60_000;

type AwsSession = Readonly<{
	accessKeyId: string;
	secretAccessKey: string;
	sessionToken: string;
}>;

type MintedSession = Readonly<{ session: AwsSession; expiresAtMs: number }>;

export type OpenSesameAwsCredentialOptions = Readonly<{
	helperPath: string;
	socketPath: string;
	connectionId: string;
	credentialRef: string;
}>;

export function createOpenSesameAwsCredentialResolver(
	options: OpenSesameAwsCredentialOptions,
) {
	const { helperPath, socketPath, connectionId, credentialRef } = options;
	if (
		!isAbsolute(helperPath) ||
		!isAbsolute(socketPath) ||
		connectionId.trim() === "" ||
		credentialRef.trim() === ""
	) {
		throw new OpenSesameAdapterError(
			"binding_invalid",
			"AWS STS needs absolute helper and daemon socket paths, a connection ID, and a credential reference",
		);
	}

	const mint = async (): Promise<MintedSession> => {
		try {
			const { stdout } = await runHelper(helperPath, [], {
				encoding: "utf8",
				timeout: 15_000,
				maxBuffer: 16_384,
				env: {
					OPENSESAME_AGENT_SOCK: socketPath,
					OPENSESAME_AWS_CONNECTION_ID: connectionId,
				},
			});
			const response = parseJsonValue(stdout);
			if (
				isJsonObject(response) &&
				response.Version === 1 &&
				isJsonString(response.AccessKeyId) &&
				response.AccessKeyId.trim() !== "" &&
				isJsonString(response.SecretAccessKey) &&
				response.SecretAccessKey.trim() !== "" &&
				isJsonString(response.SessionToken) &&
				response.SessionToken.trim() !== "" &&
				isJsonString(response.Expiration) &&
				Date.parse(response.Expiration) > Date.now()
			) {
				return {
					session: {
						accessKeyId: response.AccessKeyId,
						secretAccessKey: response.SecretAccessKey,
						sessionToken: response.SessionToken,
					},
					expiresAtMs: Date.parse(response.Expiration),
				};
			}
		} catch {
			throw new OpenSesameAdapterError(
				"aws_sts_unavailable",
				"the OpenSesame AWS credential helper did not deliver a session",
			);
		}
		throw new OpenSesameAdapterError(
			"aws_sts_unavailable",
			"the OpenSesame AWS credential helper returned an incomplete or expired session",
		);
	};

	let held: MintedSession | undefined;
	let pending: Promise<MintedSession> | undefined;

	return async (ref: string): Promise<AwsSession> => {
		if (ref !== credentialRef) {
			throw new OpenSesameAdapterError(
				"binding_invalid",
				"no AWS STS binding answers for this credential reference",
			);
		}
		if (
			held !== undefined &&
			held.expiresAtMs - Date.now() > RENEW_BEFORE_EXPIRY_MS
		) {
			return held.session;
		}
		pending ??= mint().finally(() => {
			pending = undefined;
		});
		try {
			held = await pending;
		} catch (error) {
			if (held === undefined || held.expiresAtMs <= Date.now()) throw error;
		}
		return held.session;
	};
}
