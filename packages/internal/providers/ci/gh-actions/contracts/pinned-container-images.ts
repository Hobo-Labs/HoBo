import catalog from "./pinned-container-images.json" with { type: "json" };

export type PinnedContainerImages = typeof catalog;

export const pinnedContainerImages: PinnedContainerImages = catalog;

export type PinnedImage = Readonly<{
	repository: string;
	tag: string | undefined;
	digest: string;
	reference: string;
}>;

const DIGEST = /^sha256:[0-9a-f]{64}$/u;

export function parsePinnedImage(ref: string): PinnedImage {
	const at = ref.lastIndexOf("@");
	const digest = at === -1 ? "" : ref.slice(at + 1);
	if (!DIGEST.test(digest))
		throw new Error(`expected digest-pinned image ref, got ${ref}`);
	const named = ref.slice(0, at);
	const colon = named.lastIndexOf(":");
	const tagged = colon > named.lastIndexOf("/");
	const repository = tagged ? named.slice(0, colon) : named;
	if (repository === "")
		throw new Error(`expected a repository in image ref ${ref}`);
	return {
		repository,
		tag: tagged ? named.slice(colon + 1) : undefined,
		digest,
		reference: `${repository}@${digest}`,
	};
}
