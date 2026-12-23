export function requireKnownFields(
	label: string,
	fields: readonly string[],
	known: ReadonlySet<string>,
) {
	const unknown = fields.filter((field) => !known.has(field));
	if (unknown.length)
		throw new TypeError(`Unknown ${label} field: ${unknown.join(", ")}`);
}
