import { DIGEST_PATTERN } from "@hobo/manifest-trust";

import { nodServerRequirements } from "./nod-host.js";

const sourceFiles = {
	".dockerignore":
		"2c1e93f4ab012d26a91e22b09c10e5d43af78bc4c911a056cad252e0809b0d40",
	"Dockerfile.browser":
		"473607babcb71e462d9896abe94496528d359dfd4c209f0d4226801abdba5a9a",
	"Dockerfile.workspace":
		"e69789d19ed16bbdcc5e80403ad6b8d73211bbd371e4b8e9bd73c41b2a4396e3",
	LICENSE: "f72a8fa015eaa32a6e2b693ec7977f95e39da346dc86cfba7c2ccfbb47450c47",
	NOTICE: "2c3df580ec9a981095e6bf0dc3c4cdbd5a9081d3e531e39b4b12236d0c06a8e2",
	"compose.yaml":
		"19da38e7518068214c8cdc8f0e815c1477cc8c67852eb85ae094a2d81cfb406e",
	"deployment/self-host/Caddyfile":
		"4f54a3febe348a226e4ec8afeb03b2e66bc88df958891d10d84513ee5046d300",
	"deployment/self-host/Dockerfile":
		"462d14d3ad226e3606f8629b2bae35894f50b79b68a95ec8d20343a4ad1e7431",
	"deployment/self-host/compose.yaml":
		"0ad6af9afef0bce74e92db654025c3f191c624819b6e7320fbf26a82086687a0",
	"deployment/self-host/docker-proxy.mjs":
		"8322d873d2070e98066ebf79e85fa9454fba6a03744e1a6b3073aa294b262107",
	"deployment/self-host/healthcheck.mjs":
		"0432a6c7f7ff244610e1748e3a41e5327d4e839d501a79d941224914f0f492df",
	"desktop/runtime/Dockerfile.windows":
		"d9a855f1f9bed0551a68c6d656f9aa9856fb559fa19d8147f79b28da03064efc",
	"package.json":
		"cb6c29f53a28fd376ab2c7597d86b8b580a4f81c33a9c5317c8e23858ed931b3",
	"pnpm-lock.yaml":
		"454a81e70295fefcf17c768d1282e252d0af8d16f68f86a93bc8c92636c48213",
	"pnpm-workspace.yaml":
		"ad026b8698af65d42e9d539040f3e4db04e204435d455ebf17ffdfd378bcd4a1",
	"scripts/Dockerfile.integration":
		"30c20f637004a54134032b3fc91a2d0fa89db3c3ba9a3c6fc82ef021a358f424",
	"scripts/Dockerfile.integration.dockerignore":
		"75f3c1abdce057ae70ca0caa04782659cac2c858eca63b6855b892f9aa95608f",
} satisfies Record<string, string>;

const builds = [
	{ service: "server", dockerfile: "deployment/self-host/Dockerfile" },
	{ service: "browser", dockerfile: "Dockerfile.browser" },
	{ service: "workspace", dockerfile: "Dockerfile.workspace" },
] as const satisfies readonly {
	service: keyof ReturnType<typeof nodServerRequirements>["services"];
	dockerfile: keyof typeof sourceFiles;
}[];

export function nodBuildPlan() {
	const { sourceRevision: revision, services } = nodServerRequirements();
	const file = "Qwen3.5-2B-Q4_K_M.gguf";
	return {
		revision,
		tree: "3d7052b52b9cb02191b8962c8babc544a9d607dd",
		files: { ...sourceFiles },
		images: builds.map(({ service, dockerfile }) => ({
			service,
			dockerfile,
			tag: `${services[service].bundleImage}:${revision}`,
		})),
		model: {
			file,
			url: `https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/${file}`,
			sha256:
				"aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
			bytes: 1_280_835_840,
			image:
				"ghcr.io/ggml-org/llama.cpp@sha256:4c7b1ebd19b5c6c39eed1e2205e51fb02553345e7e9d852bb9ebbebf3afead3e",
			id: "sha256:fb61cf0c20e49e4ad774a6312abced72b54dc18a282c330246b7bb0f8db80b31",
			alias: "Qwen3.5-2B",
		},
	};
}

function inspectField<T>(input: T, key: string) {
	if (Object(input) !== input || Array.isArray(input)) return undefined;
	const field: unknown = Object.getOwnPropertyDescriptor(input, key)?.value;
	return field;
}

function isText<T>(value: T): value is T & string {
	return (
		Object(value) !== value &&
		Object.prototype.toString.call(value) === "[object String]"
	);
}

export function verifyNodBuildImage<T>(
	service: (typeof builds)[number]["service"],
	inspected: T,
): string {
	const { images, revision } = nodBuildPlan();
	const image = images.find((candidate) => candidate.service === service);
	const id = inspectField(inspected, "Id");
	const tags = inspectField(inspected, "RepoTags");
	const labels = inspectField(inspectField(inspected, "Config"), "Labels");
	if (
		!image ||
		!isText(id) ||
		!DIGEST_PATTERN.test(id) ||
		inspectField(inspected, "Os") !== "linux" ||
		inspectField(inspected, "Architecture") !== "amd64" ||
		inspectField(labels, "org.opencontainers.image.revision") !== revision ||
		!Array.isArray(tags) ||
		!tags.every(isText) ||
		!tags.includes(image.tag)
	) {
		throw new Error(
			"Nod image identity does not match the pinned Linux amd64 build.",
		);
	}
	return id;
}
