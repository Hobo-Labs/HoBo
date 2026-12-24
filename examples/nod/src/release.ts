import { images, revision } from "./images.ts";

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

export const imageNames = Object.keys(images) as ImageName[];

export const nodRelease: Release = {
	repository: "https://github.com/n8n-io/nod.git",
	revision,
	tree: "3d7052b52b9cb02191b8962c8babc544a9d607dd",
	images,
	proxy: {
		name: "docker-proxy.mjs",
		bytes: 10_606,
		sha256: "8322d873d2070e98066ebf79e85fa9454fba6a03744e1a6b3073aa294b262107",
		url: `https://raw.githubusercontent.com/n8n-io/nod/${revision}/deployment/self-host/docker-proxy.mjs`,
	},
	model: {
		name: "Qwen3.5-2B-Q4_K_M.gguf",
		bytes: 1_280_835_840,
		sha256: "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
		url: "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf",
	},
};

export const backupScript: Asset = {
	name: `backup-${revision}.sh`,
	bytes: 3792,
	sha256: "54c5f51999449e9738261be273313d92df476988db6d6686377f384295a0eb94",
	url: `https://raw.githubusercontent.com/n8n-io/nod/${revision}/deployment/self-host/backup.sh`,
};

export const restoreScript: Asset = {
	name: `restore-${revision}.sh`,
	bytes: 4730,
	sha256: "71c73d1efd3cfcfe28ebf87b3ffc0bf90452299b486ddc4620e2ad9b37ec7c99",
	url: `https://raw.githubusercontent.com/n8n-io/nod/${revision}/deployment/self-host/restore.sh`,
};

export const backupHelperImage =
	"node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20";
