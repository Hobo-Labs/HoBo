import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export function filesOverLimit(dist: string, maxBytes: number): string[] {
	return readdirSync(dist, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))
		.flatMap((path) => {
			const { size } = statSync(path);
			return size > maxBytes ? [`${relative(dist, path)} (${size} bytes)`] : [];
		})
		.sort();
}
