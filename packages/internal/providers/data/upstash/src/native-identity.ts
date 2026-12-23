import { UpstashProviderError } from "./errors.js";

export function normalizeCapabilityText(value: string): string {
	let decoded = value;
	for (;;) {
		const next = decoded.replace(/%[0-9a-f]{2}/giu, (byte) =>
			String.fromCharCode(Number.parseInt(byte.slice(1), 16)),
		);
		if (next === decoded) return decoded.toLowerCase().replaceAll("-", "");
		decoded = next;
	}
}

export function carriesNativeCapability(
	text: string,
	natives: readonly string[],
): boolean {
	const serialized = normalizeCapabilityText(text);
	return natives.some((native) => {
		const normalized = normalizeCapabilityText(native);
		return normalized !== "" && serialized.includes(normalized);
	});
}

export function assertPublicResourceRef(
	resourceRef: string,
	idempotencyKey: string,
): void {
	if (!carriesNativeCapability(resourceRef, [idempotencyKey])) return;
	throw new UpstashProviderError(
		"SECRET_REFERENCE_INVALID",
		"resourceRef contains the idempotency key, which becomes the database id and gives full access; name the resource without it",
	);
}
