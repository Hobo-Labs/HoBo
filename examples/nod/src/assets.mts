import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	open,
	rename,
	rm,
} from "node:fs/promises";
import { join } from "node:path";

import { removeWhenInterrupted } from "./cleanup.mts";
import type { Asset } from "./release.ts";

export async function digest(path: string) {
	const file = await lstat(path);
	const readBit = file.uid === 1000 ? 0o400 : file.gid === 1000 ? 0o040 : 0o004;
	if (!file.isFile() || !(file.mode & readBit))
		throw new Error("Expected a regular file readable by container user 1000.");
	const hash = createHash("sha256");
	for await (const bytes of createReadStream(path)) hash.update(bytes);
	return hash.digest("hex");
}

export async function privateDirectory(path: string) {
	await mkdir(path, { recursive: true, mode: 0o700 });
	const dir = await lstat(path);
	if (
		!dir.isDirectory() ||
		dir.uid !== process.getuid?.() ||
		(dir.mode & 0o077) !== 0
	)
		throw new Error("Use a private directory owned by your account.");
}

export async function verify(path: string, asset: Asset) {
	if (
		(await lstat(path)).size !== asset.bytes ||
		(await digest(path)) !== asset.sha256
	)
		throw new Error(`Restore the verified ${asset.name} before retrying.`);
}

async function download(asset: Asset, path: string) {
	console.log(`Downloading ${asset.name}.`);
	const response = await fetch(asset.url, {
		signal: AbortSignal.timeout(900_000),
	});
	if (!response.ok || !response.body || !response.url.startsWith("https://"))
		throw new Error(
			`Could not download ${asset.name}. If upstream no longer serves it, restore a retained bundle with --store and --bundle.`,
		);
	const file = await open(path, "wx", 0o600);
	try {
		let count = 0;
		for await (const bytes of response.body) {
			count += bytes.byteLength;
			if (count > asset.bytes)
				throw new Error(`Unexpected size for ${asset.name}.`);
			await file.writeFile(bytes);
		}
	} finally {
		await file.close();
	}
}

export async function present(path: string) {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return false;
		throw error;
	}
}

export async function ensureAsset(
	asset: Asset,
	directory: string,
	offline: boolean,
	copyFrom?: string,
) {
	const target = join(directory, asset.name);
	if (!(await present(target))) {
		if (offline && !copyFrom)
			throw new Error(`Missing offline asset ${asset.name}.`);
		const temporary = await mkdtemp(join(directory, ".download-"));
		const forgetTemporary = removeWhenInterrupted(temporary);
		try {
			const path = join(temporary, asset.name);
			if (copyFrom) {
				await verify(copyFrom, asset);
				await copyFile(copyFrom, path);
			} else await download(asset, path);
			await chmod(path, 0o644);
			await verify(path, asset);
			await rename(path, target);
			return target;
		} finally {
			await rm(temporary, { recursive: true, force: true });
			forgetTemporary();
		}
	}
	await verify(target, asset);
	return target;
}
