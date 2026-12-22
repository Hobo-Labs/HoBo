import { resolve } from "node:path";
import { isJsonNumber } from "@hobo/core/json";
import type ts from "typescript";
import { typescript } from "./lazy-typescript.js";

export interface DeclarationCache {
	acquire(
		file: string,
		options: ts.CompilerOptions,
		text: string,
		languageVersion: ts.ScriptTarget | ts.CreateSourceFileOptions,
	): ts.SourceFile;
	readonly size: number;
}

export const DECLARATION_CACHE_LIMIT = 2048;

export function createDeclarationCache(
	limit = DECLARATION_CACHE_LIMIT,
): DeclarationCache {
	const held = new Map<string, ts.SourceFile>();
	return {
		get size() {
			return held.size;
		},
		acquire(file, options, text, languageVersion) {
			const format = isJsonNumber(languageVersion)
				? undefined
				: languageVersion.impliedNodeFormat;
			const key = JSON.stringify([resolve(file), options, format]);
			const previous = held.get(key);
			held.delete(key);
			const source =
				previous?.text === text
					? previous
					: typescript.createSourceFile(
							file,
							text,
							languageVersion,
							true,
							typescript.ScriptKind.TS,
						);
			held.set(key, source);
			for (const oldest of held.keys()) {
				if (held.size <= limit) break;
				held.delete(oldest);
			}
			return source;
		},
	};
}
