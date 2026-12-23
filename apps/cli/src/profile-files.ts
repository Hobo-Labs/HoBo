import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { YardSession } from "@hobo/commands";
import type { HoboProfile } from "./hobo-profile.js";
import { isJsonObject, type JsonObject, parseJsonValue } from "./json.js";
import { sameFile } from "./same-file.js";

function owned({ uid }: Readonly<{ uid: number | bigint }>) {
	return process.getuid === undefined || Number(uid) === process.getuid();
}

function destination(path: string) {
	const directory = lstatSync(dirname(path), { throwIfNoEntry: false });
	if (!directory) return;
	if (
		!directory.isDirectory() ||
		!owned(directory) ||
		(process.platform !== "win32" && (directory.mode & 0o022) !== 0)
	)
		throw new Error("HoBo session directory is unsafe.");
	const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (file && (!file.isFile() || !owned(file) || file.nlink !== 1n))
		throw new Error("HoBo session file is unsafe.");
	return file;
}

export function readSessionDocument(path: string) {
	const file = destination(path);
	if (!file) return;
	const fd = openSync(
		path,
		constants.O_RDONLY |
			(constants.O_NOFOLLOW ?? 0) |
			(constants.O_NONBLOCK ?? 0),
	);
	try {
		const opened = fstatSync(fd, { bigint: true });
		if (
			!opened.isFile() ||
			!sameFile(opened, file) ||
			opened.nlink !== 1n ||
			!owned(opened)
		)
			throw new Error("HoBo session file changed while opening.");
		const raw = parseJsonValue(readFileSync(fd, "utf8"));
		if (!isJsonObject(raw)) throw new Error("Invalid HoBo session document.");
		return raw;
	} finally {
		closeSync(fd);
	}
}

export function writeSessionDocument(
	path: string,
	document: HoboProfile | YardSession | JsonObject,
) {
	const directory = dirname(path);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const before = destination(path);
	const temporary = join(directory, `.hobo-session-${randomUUID()}.tmp`);
	const fd = openSync(temporary, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, `${JSON.stringify(document, null, 2)}\n`, "utf8");
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		const after = destination(path);
		const unchanged =
			before && after
				? sameFile(before, after) && before.ctimeNs === after.ctimeNs
				: before === after;
		if (!unchanged) throw new Error("HoBo session file changed while saving.");
		renameSync(temporary, path);
	} catch (error) {
		unlinkSync(temporary);
		throw error;
	}
}

export function projectSessionPath(projectDir: string) {
	return join(projectDir, ".hobo", "session.json");
}
