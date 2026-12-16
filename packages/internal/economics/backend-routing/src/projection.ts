export function safeProjection(value: bigint) {
	if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
	return Number(value);
}
