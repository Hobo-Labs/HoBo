import { createHash } from "node:crypto";
import type { JsonValue } from "@hobo/core";
import { STATIC_SITE_TREE_CONTRACT } from "./index.js";

export function digestOf(bytes: Uint8Array): string {
	return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

const text = (value: string) => new TextEncoder().encode(value);

export function siteFreight(
	files: Readonly<Record<string, string>>,
	executable: readonly string[] = [],
	extra: Readonly<Record<string, JsonValue>> = {},
) {
	const blobs = Object.entries(files).map(([path, body]) => ({
		path,
		bytes: text(body),
	}));
	const index = text(
		JSON.stringify({
			contract: STATIC_SITE_TREE_CONTRACT,
			...extra,
			files: blobs.map((blob) => ({
				path: blob.path,
				digest: digestOf(blob.bytes),
				size: blob.bytes.byteLength,
				...(executable.includes(blob.path) ? { executable: true } : undefined),
			})),
		}),
	);
	return {
		index,
		digest: digestOf(index),
		blobs: [index, ...blobs.map((blob) => blob.bytes)],
	};
}

export const SITE_V1 = siteFreight({
	"index.html": "<h1>v1</h1>\n",
	"assets/site.css": "body{}\n",
});
export const SITE_V2 = siteFreight({
	"index.html": "<h1>v2</h1>\n",
	"assets/site.css": "body{}\n",
	"about/index.html": "<p>about</p>\n",
});

export const RELEASE_SITE = siteFreight({
	".nojekyll": "",
	"index.html": "<h1>HoBo</h1>\n",
});
export const RELEASE_COMMIT_MESSAGE =
	"deploy: 0123456789abcdef0123456789abcdef01234567";

export const ARTIFACT_DIGEST = `sha256:${"a".repeat(64)}`;
export const SITE_DEPLOY = siteFreight(
	{
		"index.html": "<h1>v1</h1>\n",
		"assets/site.css": "body{}\n",
	},
	[],
	{ pagesArtifactDigest: ARTIFACT_DIGEST },
);
