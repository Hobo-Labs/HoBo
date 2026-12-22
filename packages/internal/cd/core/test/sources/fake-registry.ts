import { ArtifactKind, SubscriptionKind } from "../../src/_generated/cd_pb.js";
import type { RegistrySources } from "../../src/ports.js";

const PURL_FORMATS = {
	docker: { kind: ArtifactKind.OCI_IMAGE, ecosystem: "oci" },
	github: { kind: ArtifactKind.SOURCE_TREE, ecosystem: "git" },
	npm: { kind: ArtifactKind.PACKAGE, ecosystem: "npm" },
} satisfies Record<string, { kind: ArtifactKind; ecosystem: string }>;

export const fakeRegistrySources: RegistrySources = {
	createPackageDriver: () => ({
		kind: SubscriptionKind.PACKAGE_REGISTRY,
		discover: () => {
			throw new Error("no package discovery in this test");
		},
	}),
	validatePackage: () => [],
	packageKey: () => undefined,
	classifyPurl: (type) => new Map(Object.entries(PURL_FORMATS)).get(type),
	normalizeOci: (host, repository) => ({
		host: host === "mirror.test" ? "registry.mirror.test" : host,
		repository,
	}),
};
