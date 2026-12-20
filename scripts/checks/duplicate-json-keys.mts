import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

export type DuplicateKeyFinding = { file: string; line: number; key: string };

const TOKEN = /"((?:[^"\\]|\\.)*)"(\s*:)?|[{}[\]]/gu;

export function duplicateJsonKeys(
	text: string,
): { line: number; key: string }[] {
	const objects: (Set<string> | undefined)[] = [];
	const found: { line: number; key: string }[] = [];
	for (const match of text.matchAll(TOKEN)) {
		const token = match[0];
		if (token === "{") objects.push(new Set());
		else if (token === "[") objects.push(undefined);
		else if (token === "}" || token === "]") objects.pop();
		else if (match[2] !== undefined) {
			const keys = objects.at(-1);
			if (keys === undefined) continue;
			const key = JSON.parse(`"${match[1]}"`) as string;
			if (keys.has(key)) {
				const line = text.slice(0, match.index).split("\n").length;
				found.push({ line, key });
			}
			keys.add(key);
		}
	}
	return found;
}

export function trackedManifestDuplicateKeys(): DuplicateKeyFinding[] {
	return execFileSync("git", ["ls-files", "package.json", "**/package.json"], {
		encoding: "utf8",
	})
		.split(/\r?\n/u)
		.filter((file) => file !== "" && existsSync(file))
		.flatMap((file) =>
			duplicateJsonKeys(readFileSync(file, "utf8")).map((finding) => ({
				file,
				...finding,
			})),
		);
}
