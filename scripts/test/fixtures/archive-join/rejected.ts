import { mkdirSync, writeFileSync } from "node:fs";
import path, { join, resolve } from "node:path";

type ZipEntry = { fileName: string };
type TarEntry = { name: string; linkname: string };
type Request = { params: { file: string }; url: string };

const text = (bytes: Uint8Array, start: number, length: number): string =>
	Buffer.from(bytes.subarray(start, start + length)).toString("utf8");

export function extractTarHeader(into: string, block: Uint8Array): void {
	const base = text(block, 0, 100);
	const member = base.startsWith("./") ? base.slice(2) : base;
	mkdirSync(join(into, member), { recursive: true });
}

export function extractZip(root: string, zipEntry: ZipEntry): void {
	writeFileSync(path.join(root, zipEntry.fileName), "");
}

export function extractTarEntry(root: string, tarEntry: TarEntry): void {
	writeFileSync(resolve(root, tarEntry.linkname), "");
}

export function serve(root: string, req: Request): string {
	return join(root, req.params.file);
}

export function download(root: string, url: URL): string {
	return path.posix.join(root, `${url.searchParams.get("name")}.bin`);
}

export function staticFile(dist: string, req: Request): string {
	const url = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
	return join(dist, url);
}
