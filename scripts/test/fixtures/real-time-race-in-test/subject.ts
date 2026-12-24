export interface Driver {
	open(): Promise<void>;
}

export function start(): string[] {
	return ["started"];
}

export async function connect(
	driver: Driver,
	_limits: {
		readonly timeoutMs?: number;
		readonly openTimeoutMs?: number;
		readonly visibilityTimeoutMs?: number;
	},
): Promise<string> {
	await Promise.race([driver.open(), Promise.resolve()]);
	return "unknown";
}
