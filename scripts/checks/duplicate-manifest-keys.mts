const DEPENDENCY_FIELDS = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
] as const;

const SECTION = new RegExp(
	`"(${DEPENDENCY_FIELDS.join("|")})"\\s*:\\s*\\{([^{}]*)\\}`,
	"gu",
);
const KEY = /"((?:[^"\\]|\\.)*)"\s*:/gu;

export type DuplicateManifestKey = { field: string; name: string };

export function duplicateManifestKeys(text: string): DuplicateManifestKey[] {
	const duplicates: DuplicateManifestKey[] = [];
	for (const [, field = "", body = ""] of text.matchAll(SECTION)) {
		const seen = new Set<string>();
		for (const [, name = ""] of body.matchAll(KEY)) {
			if (seen.has(name)) duplicates.push({ field, name });
			seen.add(name);
		}
	}
	return duplicates;
}
