import { readFileSync } from "node:fs";
import ts from "typescript";

export const { NodeFlags, SyntaxKind } = ts;

type Edits = Map<ts.Node, string>;
class ConfigNode {
	readonly node: ts.Node;
	readonly edits: Edits;
	constructor(node: ts.Node, edits: Edits) {
		this.node = node;
		this.edits = edits;
	}
	wrap(node: ts.Node) {
		return new ConfigNode(node, this.edits);
	}
	getKindName() {
		return SyntaxKind[this.node.kind];
	}
	getFlags() {
		return this.node.flags;
	}
	getText() {
		return this.render(this.node.getStart());
	}
	getFullText() {
		return this.render(this.node.pos);
	}
	render(start: number) {
		const end = this.node.end;
		let text = this.node.getSourceFile().text.slice(start, end);
		for (const [node, value] of [...this.edits].sort(
			([a], [b]) => b.getStart() - a.getStart(),
		)) {
			if (node.getStart() >= start && node.end <= end)
				text =
					text.slice(0, node.getStart() - start) +
					value +
					text.slice(node.end - start);
		}
		return text;
	}
	replaceWithText(text: string) {
		for (const node of this.edits.keys())
			if (node.pos >= this.node.pos && node.end <= this.node.end)
				this.edits.delete(node);
		this.edits.set(this.node, text);
	}
	getChildren() {
		return this.node.getChildren().map((n) => this.wrap(n));
	}
	getFirstChildByKind(kind: ts.SyntaxKind) {
		return this.getChildren().find((n) => n.node.kind === kind);
	}
	getParentIfKind(kind: ts.SyntaxKind) {
		const parent = this.node.parent;
		return parent?.kind === kind ? this.wrap(parent) : undefined;
	}
	forEachDescendant(visit: (node: ConfigNode) => void) {
		const walk = (node: ts.Node) => {
			visit(this.wrap(node));
			node.forEachChild(walk);
		};
		this.node.forEachChild(walk);
	}
	getDescendantsOfKind(kind: ts.SyntaxKind) {
		const result: ConfigNode[] = [];
		this.forEachDescendant((n) => {
			if (n.node.kind === kind) result.push(n);
		});
		return result;
	}
	isExported() {
		return (
			this.node
				.getModifiers()
				?.some((m) => m.kind === SyntaxKind.ExportKeyword) ?? false
		);
	}
	getName() {
		const n = this.node;
		if (
			ts.isVariableDeclaration(n) ||
			ts.isPropertyAccessExpression(n) ||
			ts.isParameter(n) ||
			ts.isMethodDeclaration(n)
		)
			return n.name.getText();
	}
	getProperties() {
		return ts.isObjectLiteralExpression(this.node)
			? this.node.properties.map((n) => this.wrap(n))
			: [];
	}
	getProperty(name: string) {
		return this.getProperties().find((n) => n.getName() === name);
	}
	getElements() {
		return ts.isArrayLiteralExpression(this.node)
			? this.node.elements.map((n) => this.wrap(n))
			: [];
	}
	getParameters() {
		return ts.isMethodDeclaration(this.node)
			? this.node.parameters.map((n) => this.wrap(n))
			: [];
	}
	getBody() {
		if (ts.isMethodDeclaration(this.node) && this.node.body)
			return this.wrap(this.node.body);
	}
	getExpression() {
		if (
			ts.isPropertyAccessExpression(this.node) ||
			ts.isCallExpression(this.node)
		)
			return this.wrap(this.node.expression);
	}
}

const matches = (kind: ts.SyntaxKind) => (value?: ConfigNode) =>
	value?.node.kind === kind;
export const Node = {
	isStringLiteral: matches(SyntaxKind.StringLiteral),
	isNumericLiteral: matches(SyntaxKind.NumericLiteral),
	isTrueLiteral: matches(SyntaxKind.TrueKeyword),
	isFalseLiteral: matches(SyntaxKind.FalseKeyword),
	isNullLiteral: matches(SyntaxKind.NullKeyword),
	isIdentifier: matches(SyntaxKind.Identifier),
	isArrayLiteralExpression: matches(SyntaxKind.ArrayLiteralExpression),
	isObjectLiteralExpression: matches(SyntaxKind.ObjectLiteralExpression),
	isPropertyAssignment: matches(SyntaxKind.PropertyAssignment),
	isMethodDeclaration: matches(SyntaxKind.MethodDeclaration),
	isPropertyAccessExpression: matches(SyntaxKind.PropertyAccessExpression),
	isCallExpression: matches(SyntaxKind.CallExpression),
};

export class Project {
	addSourceFileAtPath(file: string) {
		return new ConfigNode(
			ts.createSourceFile(
				file,
				readFileSync(file, "utf8"),
				ts.ScriptTarget.Latest,
				true,
			),
			new Map(),
		);
	}
}
