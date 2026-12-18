import { writeFileSync } from "node:fs";

type SafeLiteral<L extends string> = string & { readonly language: L };

declare function quoteTypeScriptString(
	value: string,
): SafeLiteral<"typescript">;

export function writeQuoted(path: string, value: string): void {
	writeFileSync(
		path,
		`export const value = ${quoteTypeScriptString(value)};\n`,
	);
}

export function writeBranded(path: string, body: SafeLiteral<"yaml">): void {
	writeFileSync(path, `name: ${body}\n`);
}

export function writeLines(path: string, lines: readonly string[]): void {
	writeFileSync(path, `${lines.join("\n")}\n`);
}

export function writeStamp(path: string): void {
	writeFileSync(path, `generated ${Date.now()} ${JSON.stringify(path)}\n`);
}
