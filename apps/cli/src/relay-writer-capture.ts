import {
	CAPTURE_SECRET_TOOL,
	createSecretCaptureApp,
	type ParsedSecretCaptureSpec,
	SecretStoreConnectorError,
	secretCaptureSpec,
} from "@hobo/mcp";
import { z } from "zod";
import {
	WRITER_IDENTITY_NAME,
	WRITER_SECRET_NAME,
} from "./mcp-secret-capture.js";
import type { RelayStoreWriter } from "./relay-owner-session.js";

const CLIENT_ID = secretCaptureSpec({
	name: "INFISICAL_WRITER_CLIENT_ID",
	target: "handoff",
	label: `${WRITER_IDENTITY_NAME} client ID`,
	purpose: `The Universal Auth client ID of the config service's ${WRITER_IDENTITY_NAME} identity.`,
	minBytes: 1,
	maxBytes: 200,
	charset: "printable-line",
	pattern: "^[A-Za-z0-9._-]+$",
});
const CLIENT_SECRET = secretCaptureSpec({
	name: WRITER_SECRET_NAME,
	target: "handoff",
	label: `One-use client secret of ${WRITER_IDENTITY_NAME}`,
	purpose:
		"Create a client secret limited to one use and a few minutes. The relay spends it on this sign-out and keeps nothing.",
	minBytes: 16,
	maxBytes: 1000,
	charset: "printable-line",
	pattern: "^[!-~]+$",
});

const OpenedForm = z.object({
	kind: z.literal("error"),
	error: z.object({
		data: z.object({
			elicitations: z.tuple([z.object({ url: z.url() })]),
		}),
	}),
});

export type CaptureRelayWriter = (input: {
	readonly show: (url: string, what: string) => void;
}) => Promise<
	Readonly<{
		writer: RelayStoreWriter | undefined;
		close: () => Promise<void>;
	}>
>;

const notConnected = async (): Promise<never> => {
	throw new SecretStoreConnectorError("not-connected");
};

export function createRelayWriterCapture(
	options: { readonly waitMs?: number } = {},
): CaptureRelayWriter {
	const waitMs = options.waitMs ?? 10 * 60_000;
	return async ({ show }) => {
		let settle: (value: string | undefined) => void = () => undefined;
		const app = createSecretCaptureApp({
			specs: [CLIENT_ID, CLIENT_SECRET],
			ttlMs: waitMs,
			handoffFor: () => ({
				held: () => false,
				link: () => undefined,
				receive: async (secret) => settle(secret.reveal()),
				cancel: () => settle(undefined),
			}),
			connector: {
				status: async () => ({
					connected: false,
					reason: "This form hands its value to the waiting sign-out only.",
					nextStep: "Enter it in the open form.",
				}),
				authorizeWriter: notConnected,
				store: notConnected,
				endWriterSession: async () => "none",
			},
		});
		const ask = async (spec: ParsedSecretCaptureSpec) => {
			const answered = new Promise<string | undefined>((resolve) => {
				const deadline = setTimeout(() => resolve(undefined), waitMs);
				settle = (value) => {
					clearTimeout(deadline);
					resolve(value);
				};
			});
			const opened = await app.callTool(
				CAPTURE_SECRET_TOOL,
				{ name: spec.name },
				{ apps: false, formElicitation: false, urlElicitation: true },
			);
			const form = OpenedForm.safeParse(opened);
			if (!form.success) {
				settle(undefined);
				return undefined;
			}
			show(form.data.error.data.elicitations[0].url, spec.label);
			return answered;
		};
		try {
			const clientId = await ask(CLIENT_ID);
			const clientSecret =
				clientId === undefined ? undefined : await ask(CLIENT_SECRET);
			return {
				writer:
					clientId === undefined || clientSecret === undefined
						? undefined
						: { clientId, clientSecret },
				close: () => app.close(),
			};
		} catch (error) {
			await app.close();
			throw error;
		}
	};
}

export const captureRelayWriter = createRelayWriterCapture();
