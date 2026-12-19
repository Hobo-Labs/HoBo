import {
	TYPESCRIPT_GLOBALS,
	TYPESCRIPT_RESERVED_WORDS,
} from "@hobo/core/source-literals";

const PLAIN_IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;

export function isPlainIdentifier(name: string): boolean {
	return PLAIN_IDENTIFIER.test(name);
}

export function isReservedWord(name: string): boolean {
	return TYPESCRIPT_RESERVED_WORDS.has(name);
}

export function shadowsGlobal(name: string): boolean {
	return TYPESCRIPT_GLOBALS.has(name);
}
