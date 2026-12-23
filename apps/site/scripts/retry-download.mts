import { setTimeout as sleep } from "node:timers/promises";

export const retryDelaysMs = [2_000, 10_000, 30_000] as const;

export async function retryDownload<T>(
	name: string,
	download: () => T | Promise<T>,
	wait: (ms: number) => Promise<void> = sleep,
): Promise<T> {
	for (const delay of retryDelaysMs) {
		try {
			return await download();
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			console.warn(
				`Could not download ${name}. Trying again in ${delay / 1000}s. ${reason}`,
			);
			await wait(delay);
		}
	}
	return download();
}
