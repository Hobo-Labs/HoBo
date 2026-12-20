import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const NAME = "@hobo-fixtures/widget";
export const UNSCOPED_NAME = "hobo-fixtures-widget";

export function fixture(name: string): Uint8Array {
	return new Uint8Array(
		readFileSync(new URL(`../test/fixtures/${name}`, import.meta.url)),
	);
}

export function digestOf(bytes: Uint8Array): string {
	return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export const TARBALL = fixture("widget-1.2.3.tgz");
export const TAMPERED = fixture("widget-1.2.3-tampered.tgz");
export const UNSCOPED_TARBALL = fixture("unscoped-widget-1.2.3.tgz");
