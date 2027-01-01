import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	isArray,
	isObject,
	isString,
	type Json,
	parseUnknownJson,
} from "../lib/pins-json.ts";
import { SEMVER_CORE } from "../lib/release-version.mts";
import { distributions } from "./distributions.mts";

const sha256 = /^[0-9a-f]{64}$/u;

function requiredFiles(name: string, properties: Json | undefined): string[] {
	switch (name.split("/").at(-1)) {
		case "hobo-site":
			return ["/site/httpd.conf", "/site/dist/index.html"];
		case "hobo-fleet-relay":
			return ["/usr/local/bin/iroh-relay"];
		case "hobo-sdk": {
			const labels = isArray(properties)
				? properties.filter(
						(entry) =>
							isObject(entry) &&
							entry.name ===
								"syft:image:labels:org.opencontainers.image.version",
					)
				: [];
			const label = labels[0];
			if (
				labels.length !== 1 ||
				!isObject(label) ||
				!isString(label.value) ||
				!SEMVER_CORE.test(label.value)
			) {
				throw new Error("SDK inventory requires a single image version label");
			}
			const version = label.value;
			return [
				"/sdk/artifacts/MANIFEST.json",
				...distributions.map(
					({ name }) => `/sdk/artifacts/hobo-labs-${name}-${version}.tgz`,
				),
			];
		}
		default:
			throw new Error("Unsupported inventory subject");
	}
}

export function verifyOciInventory(
	bom: Json | undefined,
	name: string,
	digest: string,
): void {
	if (
		!isObject(bom) ||
		bom.bomFormat !== "CycloneDX" ||
		!isObject(bom.metadata) ||
		!isArray(bom.components)
	)
		throw new Error("Incomplete CycloneDX inventory");
	const subject = bom.metadata.component;
	if (
		!isObject(subject) ||
		subject.type !== "container" ||
		subject.name !== name ||
		subject.version !== digest ||
		!/^sha256:[0-9a-f]{64}$/u.test(digest)
	) {
		throw new Error("Inventory does not match the pushed image");
	}
	for (const path of requiredFiles(name, bom.metadata.properties)) {
		const files = bom.components.filter(
			(file) => isObject(file) && file.type === "file" && file.name === path,
		);
		const file = files[0];
		if (
			files.length !== 1 ||
			!isObject(file) ||
			!isArray(file.hashes) ||
			!file.hashes.some(
				(hash) =>
					isObject(hash) &&
					hash.alg === "SHA-256" &&
					isString(hash.content) &&
					sha256.test(hash.content),
			)
		) {
			throw new Error(`Expected one file with SHA-256 in inventory: ${path}`);
		}
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [, , path, name, digest] = process.argv;
	if (!path || !name || !digest)
		throw new Error("Expected SBOM path, image name and digest");
	verifyOciInventory(
		parseUnknownJson(JSON.parse(readFileSync(path, "utf8"))),
		name,
		digest,
	);
}
