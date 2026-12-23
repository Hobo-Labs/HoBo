const printableField = /^[a-z][A-Za-z]{0,23}$/;

export function requireKnownFields(
	label: string,
	fields: readonly string[],
	known: ReadonlySet<string>,
) {
	const unknown = fields
		.filter((field) => !known.has(field))
		.map((field) => (printableField.test(field) ? field : "(name withheld)"));
	if (unknown.length)
		throw new TypeError(`Unknown ${label} field: ${unknown.join(", ")}`);
}
