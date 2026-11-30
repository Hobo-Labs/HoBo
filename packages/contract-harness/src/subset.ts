const tagOf = Object.prototype.toString;

interface ComparedRecord {
	readonly [key: string]: ComparedValue;
}

type ComparedValue =
	| string
	| number
	| boolean
	| bigint
	| symbol
	| null
	| undefined
	| ((...args: never[]) => void)
	| readonly ComparedValue[]
	| ComparedRecord;

function isComparedRecord<T>(value: T): value is T & ComparedRecord {
	return (
		Object(value) === value &&
		!Array.isArray(value) &&
		!(value instanceof Function)
	);
}

function strictlyEqual<Value>(left: Value, right: Value): boolean {
	return left === right;
}

function runtimeKind<T>(value: T): string {
	if (value instanceof Function) return "function";
	if (Object(value) === value) return "object";
	return tagOf.call(value);
}

export function isRecursiveSubset<Expected, Actual>(
	expected: Expected,
	actual: Actual,
	path = "$",
): boolean {
	if (strictlyEqual<Expected | Actual>(expected, actual)) {
		return true;
	}

	if (expected === null || expected === undefined) {
		return false;
	}

	if (runtimeKind(expected) !== runtimeKind(actual)) {
		return false;
	}

	if (Array.isArray(expected)) {
		if (!Array.isArray(actual) || expected.length > actual.length) {
			return false;
		}
		return expected.every((item, index) =>
			isRecursiveSubset(item, actual[index], `${path}[${index}]`),
		);
	}

	if (isComparedRecord(expected)) {
		if (!isComparedRecord(actual)) {
			return false;
		}
		return Object.keys(expected).every((key) =>
			isRecursiveSubset(expected[key], actual[key], `${path}.${key}`),
		);
	}

	return false;
}

export function subsetMismatchPath<Expected, Actual>(
	expected: Expected,
	actual: Actual,
	path = "$",
): string | undefined {
	if (isRecursiveSubset(expected, actual, path)) {
		return undefined;
	}

	if (!isComparedRecord(expected) || !isComparedRecord(actual)) {
		return path;
	}

	for (const key of Object.keys(expected)) {
		const childPath = `${path}.${key}`;
		if (!(key in actual)) {
			return childPath;
		}
		const nested = subsetMismatchPath(expected[key], actual[key], childPath);
		if (nested) {
			return nested;
		}
	}

	return path;
}
