import { writeFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

export function writeModule(path: string, name: string): void {
	writeFileSync(path, `export const ${name} = 1;\n`);
}

export function readField(field: string): void {
	new Function(`return globalThis.${field};`)();
}

export function evaluateLater(name: string): void {
	const source = `globalThis.${name}`;
	runInNewContext(source);
}
