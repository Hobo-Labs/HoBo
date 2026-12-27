import {
	SECRET_CAPTURE_SEAL_SOURCE,
	SECRET_CAPTURE_VIEW_ONLY_FORM_META_KEY,
} from "@hobo/mcp";
import { z } from "zod";

const seal = new Function(`return (${SECRET_CAPTURE_SEAL_SOURCE})`)();
const envelope = z.object({
	epk: z.record(z.string(), z.string()),
	iv: z.string(),
	ciphertext: z.string(),
});
export const APPS_CLIENT = {
	extensions: {
		"io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
	},
};
export const captureResult = z.object({
	structuredContent: z.object({
		ticketId: z.string(),
		name: z.string(),
		channel: z.literal("mcp-app"),
	}),
	_meta: z.object({
		[SECRET_CAPTURE_VIEW_ONLY_FORM_META_KEY]: z.object({
			formToken: z.string(),
			key: z.record(z.string(), z.string()),
		}),
	}),
});
export async function sealedAnswer(
	result: z.infer<typeof captureResult>,
	value: string,
) {
	const {
		structuredContent: { ticketId, name },
		_meta,
	} = result;
	const { key, formToken } = _meta[SECRET_CAPTURE_VIEW_ONLY_FORM_META_KEY];
	const sealed = envelope.parse(
		await seal(
			globalThis.crypto.subtle,
			key,
			value,
			ticketId,
			`${ticketId}:${name}`,
		),
	);
	return { ticketId, formToken, sealed: { ticketId, ...sealed } };
}
