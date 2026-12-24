import { createVercelProvider } from "@hobo/cloud-vercel";
import type { RegistrableProvider } from "@hobo/control-plane";

type VercelManifest = ReturnType<
	ReturnType<typeof createVercelProvider>["capabilityManifest"]
>;
type RegistrableManifest = ReturnType<
	RegistrableProvider["capabilityManifest"]
>;

function manifestObject(
	document: VercelManifest["capabilities"],
): RegistrableManifest["capabilities"] {
	if (!(document instanceof Object) || Array.isArray(document))
		throw new Error("the Vercel capability manifest must publish objects");
	return document;
}

export function createRegistrableVercelProvider(): RegistrableProvider {
	const provider = createVercelProvider();
	return {
		...provider,
		capabilityManifest() {
			const manifest = provider.capabilityManifest();
			return {
				...manifest,
				capabilities: manifestObject(manifest.capabilities),
				cost: manifestObject(manifest.cost),
			};
		},
	};
}
