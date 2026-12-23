import { chmodSync, closeSync, existsSync, openSync, statSync } from "node:fs";

export function createPrivately(path: string): void {
	if (existsSync(path)) return;
	closeSync(openSync(path, "a", 0o600));
}

export function keepPrivate(path: string): void {
	createPrivately(path);
	for (const file of [path, `${path}-wal`, `${path}-shm`]) {
		const found = statSync(file, { throwIfNoEntry: false });
		if (found?.uid === process.getuid?.() && found && found.mode & 0o007) {
			chmodSync(file, found.mode & 0o770);
		}
	}
}
