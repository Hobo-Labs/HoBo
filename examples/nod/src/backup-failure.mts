import type { FailureReason } from "./backup-journal.mts";

export class BackupFailure extends Error {
	pausedNod = false;
	constructor(
		readonly reason: FailureReason,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
	}
}

const sqliteFull = 13;

export const isDiskFull = (error: Error | undefined): boolean =>
	error !== undefined &&
	(("code" in error && (error.code === "ENOSPC" || error.code === "EDQUOT")) ||
		("errcode" in error && error.errcode === sqliteFull) ||
		(error.cause instanceof Error && isDiskFull(error.cause)));

export async function* stoppable(
	source: AsyncIterable<Uint8Array>,
	signal: AbortSignal,
) {
	for await (const part of source) {
		signal.throwIfAborted();
		yield part;
	}
}

export function asBackupFailure(
	error: Error | undefined,
	interrupted: boolean,
) {
	if (error instanceof BackupFailure && error.reason === "services")
		return error;
	if (interrupted)
		return new BackupFailure(
			"interrupted",
			"The backup was interrupted. Earlier backups were kept.",
			{ cause: error },
		);
	if (isDiskFull(error))
		return new BackupFailure(
			"disk-full",
			"The disk is full. Earlier backups were kept. Free some space, then back up again.",
			{ cause: error },
		);
	if (error instanceof BackupFailure) return error;
	return new BackupFailure(
		"unexpected",
		error?.message ?? "The backup failed.",
		{ cause: error },
	);
}
