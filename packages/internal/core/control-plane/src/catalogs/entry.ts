import { createHash } from "node:crypto";
import { CueConstraintError } from "@hobo/core/cue";
import {
	parseProviderManifest,
	providerFromManifest,
} from "@hobo/manifest-provider";
import {
	type ParsedCatalogEntry,
	parseCatalogEntry,
} from "../_generated/cue/catalogs/parse.js";
import type { CatalogEntry } from "../_generated/cue/catalogs/types.js";
import {
	definitionsFor,
	type ResourceDefinition,
	registeredCapabilityVersion,
	registerProviderFact,
} from "../registry/catalog.js";
import { CatalogError } from "./errors.js";

export function contentDigest(content: string): string {
	return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function manifestOf(content: string) {
	const parsed = parseProviderManifest(content, "yaml");
	if (!parsed.ok)
		throw new CatalogError(
			"content-invalid",
			parsed.issues
				.slice(0, 5)
				.map(({ path, message }) => (path ? `${path}: ${message}` : message))
				.join("; "),
		);
	return parsed.manifest;
}

function line(text: string, limit: number): string {
	const words = text.replace(/[\p{C}\p{Z}]+/gu, " ").trim();
	return [...words].slice(0, limit).join("").trim();
}

function invalidField({ message }: CueConstraintError): CatalogError {
	return new CatalogError(
		"content-invalid",
		`the manifest does not fit a catalog entry: ${message}`,
	);
}

export function providerEntry(manifest: string): ParsedCatalogEntry {
	const content = manifest.replaceAll("\r\n", "\n");
	const { provider } = manifestOf(content);
	if (providerDefinitions(content).length === 0)
		throw new CatalogError(
			"content-invalid",
			"capabilities.mappings: declare at least one capability",
		);
	try {
		return parseCatalogEntry({
			kind: "provider",
			id: provider?.id,
			title: line(provider?.displayName ?? "", 80),
			summary: line(provider?.description ?? "", 240),
			content,
			digest: contentDigest(content),
		});
	} catch (error) {
		throw error instanceof CueConstraintError ? invalidField(error) : error;
	}
}

export function providerDefinitions(content: string): ResourceDefinition[] {
	return definitionsFor(providerFromManifest(manifestOf(content)));
}

export function readableDefinitions({
	kind,
	content,
}: Pick<CatalogEntry, "kind" | "content">): ResourceDefinition[] {
	if (kind !== "provider") return [];
	try {
		return providerDefinitions(content);
	} catch (error) {
		if (error instanceof CatalogError) return [];
		throw error;
	}
}

export function entryVersion(entry: CatalogEntry): string | undefined {
	return readableDefinitions(entry).length === 0
		? undefined
		: registeredCapabilityVersion(
				registerProviderFact(providerFromManifest(manifestOf(entry.content)))
					.data,
			)?.version;
}

export function verified(entry: CatalogEntry): boolean {
	return entry.digest === contentDigest(entry.content);
}
