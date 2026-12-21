export type Query = {
	declarations: readonly string[];
	assertions: readonly string[];
	values: readonly string[];
};
type Component = {
	declarations: string[];
	assertions: string[];
	names: string[];
	indexes: number[];
	values: string[];
};
function component(): Component {
	return {
		declarations: [],
		assertions: [],
		names: [],
		indexes: [],
		values: [],
	};
}
const builtin =
	/^(?:[0-9]+(?:\.[0-9]+)?|true|false|and|or|not|ite|distinct|=>|[+*=-]|[<>]=?|to_int|to_real|is_int|str\.(?:len|suffixof|prefixof|contains)|str\.\+\+)$/;
export function references(assertion: string) {
	const names = new Set<string>();
	let depth = 0;
	for (const [token] of assertion.matchAll(
		/"(?:""|[^"])*"|\|[^|]*\||[^\s()"|]+|[()"|]/g,
	)) {
		if (token === "(") depth++;
		else if (token === ")") {
			if (--depth < 0) return;
		} else if (token.startsWith("|") && token.length > 1) names.add(token);
		else if (token.startsWith('"') && token.length > 1) continue;
		else if (!builtin.test(token)) return;
	}
	if (depth === 0) return [...names];
}
export function components(query: Query, terms = new Map<string, string[]>()) {
	const owners = new Map<string, Component>();
	const ground = component();
	const groups = new Set([ground]);
	for (const declaration of query.declarations) {
		const match =
			/^\(declare-(const|fun) (\|[^|"\\\r\n]+\|) (\((?:Bool|Int|Real|String)\) )?(?:Bool|Int|Real|String)\)$/.exec(
				declaration,
			);
		if (!match || (match[1] === "fun") !== Boolean(match[3])) return;
		const name = match[2];
		if (!name || owners.has(name) || builtin.test(name.slice(1, -1))) return;
		const part = component();
		part.names.push(name);
		part.declarations.push(declaration);
		groups.add(part);
		owners.set(name, part);
	}
	for (const assertion of query.assertions) {
		let refs = terms.get(assertion);
		if (!refs) {
			refs = references(assertion);
			if (!refs) return;
			if (terms.size >= 16384) terms.clear();
			terms.set(assertion, refs);
		}
		let group: Component | undefined;
		for (const token of refs) {
			const other = owners.get(token);
			if (!other) return;
			if (!group) {
				group = other;
				continue;
			}
			if (group === other) continue;
			const target: Component =
				group.names.length >= other.names.length ? group : other;
			const source = target === group ? other : group;
			for (const name of source.names) owners.set(name, target);
			target.names.push(...source.names);
			target.assertions.push(...source.assertions);
			target.declarations.push(...source.declarations);
			groups.delete(source);
			group = target;
		}
		(group ?? ground).assertions.push(assertion);
	}
	for (const [index, value] of query.values.entries()) {
		const group = owners.get(value);
		if (!group) return;
		group.indexes.push(index);
		group.values.push(value);
	}
	return [...groups].filter((g) => g.assertions.length || g.indexes.length);
}
