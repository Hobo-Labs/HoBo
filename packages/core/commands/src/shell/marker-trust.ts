import { lstat, stat } from "node:fs/promises";
import path from "node:path";

export interface MarkerOwner {
	readonly uid: number;
	readonly gid: number | undefined;
}

type Role = "marker" | "between" | "walked";

export async function untrustedMarker(
	walked: string,
	marker: string,
	owner: MarkerOwner | undefined,
): Promise<string | null> {
	if (owner === undefined) return null;
	const own = await describe(marker, owner, "marker");
	if (own !== null) return own;
	for (const dir of holdingDirectories(walked, marker)) {
		const reason = await describe(
			dir,
			owner,
			dir === walked ? "walked" : "between",
		);
		if (reason !== null) return reason;
	}
	return null;
}

function holdingDirectories(walked: string, marker: string): string[] {
	const dirs: string[] = [];
	for (
		let dir = path.dirname(marker);
		dir.length >= walked.length;
		dir = path.dirname(dir)
	) {
		dirs.unshift(dir);
		if (dir === walked || path.dirname(dir) === dir) break;
	}
	return dirs;
}

async function describe(
	target: string,
	owner: MarkerOwner,
	role: Role,
): Promise<string | null> {
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = role === "walked" ? await stat(target) : await lstat(target);
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? String(error.code) : "";
		return `cannot examine ${target} (${code || String(error)})`;
	}
	const reasons = problems(info, owner, role);
	if (reasons.length === 0) return null;
	const what = role === "marker" ? "" : `${target} is `;
	return `${what}${reasons.join(" and ")} (owner uid ${info.uid}, gid ${info.gid}, mode ${octal(info.mode)})`;
}

function problems(
	info: {
		isSymbolicLink(): boolean;
		uid: number;
		gid: number;
		mode: number;
	},
	owner: MarkerOwner,
	role: Role,
): string[] {
	if (role !== "walked" && info.isSymbolicLink()) return ["a symlink"];
	const reasons: string[] = [];
	if (role === "marker") {
		if (info.uid !== owner.uid) reasons.push(`not owned by uid ${owner.uid}`);
		if ((info.mode & 0o002) !== 0) reasons.push("world-writable");
		else if ((info.mode & 0o020) !== 0 && !isPrivateGroup(info.gid, owner))
			reasons.push("writable by a group that is not the user's private group");
		return reasons;
	}
	if (info.uid !== owner.uid && info.uid !== 0)
		reasons.push(`owned by neither uid ${owner.uid} nor root`);
	if ((info.mode & 0o002) !== 0) reasons.push("world-writable");
	return reasons;
}

function isPrivateGroup(gid: number, owner: MarkerOwner): boolean {
	return gid === owner.gid && gid === owner.uid;
}

function octal(mode: number): string {
	return (mode & 0o7777).toString(8).padStart(4, "0");
}
