export class SdkDeclarationError extends TypeError {
	readonly declaration: string;
	readonly path: string;

	constructor(declaration: string, path: string, message: string) {
		super(`${declaration}.${path}: ${message}`);
		this.name = "SdkDeclarationError";
		this.declaration = declaration;
		this.path = path;
	}
}

const tagOf = Object.prototype.toString;

function isString<T>(value: T): value is T & string {
	return tagOf.call(value) === "[object String]";
}

function isObjectRecord<T>(value: T): value is T & object {
	return Object(value) === value && !(value instanceof Function);
}

export function requireNonEmptyString<T>(
	declaration: string,
	path: string,
	value: T,
): T & string {
	if (!isString(value) || value.length === 0) {
		throw new SdkDeclarationError(
			declaration,
			path,
			"must be a non-empty string",
		);
	}
	return value;
}

export function requireRecord<T>(
	declaration: string,
	path: string,
	value: T,
): T & object {
	if (!isObjectRecord(value) || Array.isArray(value)) {
		throw new SdkDeclarationError(declaration, path, "must be an object");
	}
	return value;
}

export function deepFreeze<T>(value: T): T {
	if (!isObjectRecord(value)) return value;
	for (const key of Object.getOwnPropertyNames(value)) {
		const child = Object.getOwnPropertyDescriptor(value, key)?.value;
		if (isObjectRecord(child) && !Object.isFrozen(child)) {
			deepFreeze(child);
		}
	}
	return Object.freeze(value);
}
