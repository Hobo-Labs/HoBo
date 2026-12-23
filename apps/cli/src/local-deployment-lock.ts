import { join } from "node:path";
import {
	acquireLocalStateLock,
	LocalStateLockBusyError,
} from "./local-state-lock.js";

export const LOCK_FILE = "local-deployment-lock.sqlite";

export function acquireLocalDeploymentLock(directory: string): () => void {
	try {
		return acquireLocalStateLock(join(directory, LOCK_FILE));
	} catch (cause) {
		if (!(cause instanceof LocalStateLockBusyError)) throw cause;
		throw new Error(
			"Another hobo up operation holds the local deployment lock",
			{
				cause,
			},
		);
	}
}
