export function errorCode(cause: unknown): string | undefined {
	return cause instanceof Error && "code" in cause
		? String(cause.code)
		: undefined;
}
