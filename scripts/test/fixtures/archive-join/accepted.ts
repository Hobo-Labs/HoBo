import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveInside } from "../../../../packages/internal/core/kernel/src/contained-path.ts";

type TarEntry = { name: string };

export function extractTarEntry(root: string, tarEntry: TarEntry): void {
	writeFileSync(resolveInside(root, tarEntry.name), "");
}

export function extractMember(root: string, member: string): string {
	const contained = resolveInside(root, member);
	return join(contained, "index.json");
}

export function listTar(root: string): string[] {
	const entries = readdirSync(root, { withFileTypes: true });
	return entries.map((entry) => join(root, entry.name));
}
