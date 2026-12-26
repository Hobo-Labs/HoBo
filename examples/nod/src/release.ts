import { type images, imagesOf, revision } from "./images.ts";

export type Asset = Readonly<{
	name: string;
	bytes: number;
	sha256: string;
	url: string;
}>;

export type ImageName = keyof typeof images;

export type Release = Readonly<{
	repository: string;
	revision: string;
	tree: string;
	images: Readonly<Record<ImageName, string>>;
	proxy: Asset;
	model: Asset;
}>;

const model: Asset = {
	name: "Qwen3.5-2B-Q4_K_M.gguf",
	bytes: 1_280_835_840,
	sha256: "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
	url: "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf",
};

const deploymentFile = (revision: string, name: string) =>
	`https://raw.githubusercontent.com/n8n-io/nod/${revision}/deployment/self-host/${name}`;

const pinned = (
	revision: string,
	tree: string,
	proxy: Pick<Asset, "bytes" | "sha256">,
): Release => ({
	repository: "https://github.com/n8n-io/nod.git",
	revision,
	tree,
	images: imagesOf(revision),
	proxy: {
		name: "docker-proxy.mjs",
		...proxy,
		url: deploymentFile(revision, "docker-proxy.mjs"),
	},
	model,
});

export const releases: readonly Release[] = [
	pinned(
		"3ff582d06657b438ef8c2ad2f496290e8f0e4fc5",
		"3d7052b52b9cb02191b8962c8babc544a9d607dd",
		{
			bytes: 10_606,
			sha256:
				"8322d873d2070e98066ebf79e85fa9454fba6a03744e1a6b3073aa294b262107",
		},
	),
	pinned(
		"06ac45b156f514ab4f60ff5d8f19924de22c90ce",
		"a3115315d406631e521ecd1aef525838028735f3",
		{
			bytes: 10_823,
			sha256:
				"e365f9d1500dedc5a0e617915084afde1b07c1120c141e2e2a5c87f539923458",
		},
	),
];

export function releaseOf(revision: string) {
	const release = releases.find((each) => each.revision === revision);
	if (!release) throw new Error(`This HoBo does not know Nod ${revision}.`);
	return release;
}

export const nodRelease = releaseOf(revision);

export const imageNames = Object.keys(nodRelease.images) as ImageName[];

export const backupScriptOf = (revision: string): Asset => ({
	name: `backup-${revision}.sh`,
	bytes: 3792,
	sha256: "54c5f51999449e9738261be273313d92df476988db6d6686377f384295a0eb94",
	url: deploymentFile(revision, "backup.sh"),
});

export const restoreScriptOf = (revision: string): Asset => ({
	name: `restore-${revision}.sh`,
	bytes: 4730,
	sha256: "71c73d1efd3cfcfe28ebf87b3ffc0bf90452299b486ddc4620e2ad9b37ec7c99",
	url: deploymentFile(revision, "restore.sh"),
});

const notice = (
	revision: string,
	name: string,
	pin: Pick<Asset, "bytes" | "sha256">,
): Asset => ({
	name: `${name}-${revision}`,
	...pin,
	url: `https://raw.githubusercontent.com/n8n-io/nod/${revision}/${name}`,
});

export const noticesOf = (revision: string) => ({
	LICENSE: notice(revision, "LICENSE", {
		bytes: 11_339,
		sha256: "f72a8fa015eaa32a6e2b693ec7977f95e39da346dc86cfba7c2ccfbb47450c47",
	}),
	NOTICE: notice(revision, "NOTICE", {
		bytes: 633,
		sha256: "2c3df580ec9a981095e6bf0dc3c4cdbd5a9081d3e531e39b4b12236d0c06a8e2",
	}),
});

export const backupHelperImage =
	"node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20";
