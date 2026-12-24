import type { JsonValue } from "@hobo-labs/core/json";
import type { SecretCaptureToolResult } from "../src/index.js";
import type { OwnerPage } from "../src/secret-capture/owner-page.js";

declare const page: OwnerPage;

// @ts-expect-error
export const asText: string = page;
// @ts-expect-error
export const asJson: JsonValue = page;
export const asToolResult: SecretCaptureToolResult = {
	// @ts-expect-error
	content: [{ type: "text", text: page }],
	// @ts-expect-error
	structuredContent: { url: page },
	isError: false,
};
