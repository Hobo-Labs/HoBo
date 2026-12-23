import { createRequire } from "node:module";
import { join, posix } from "node:path";

interface ParsedFile {
	readonly fileName: string;
	readonly text: string;
	getOrCreateNodeAtIndex(index: number): ParsedNode;
}

interface ParsedNode {
	readonly index: number;
	getSourceFile(): ParsedFile;
}

interface DeclarationHandle {
	resolve(): ParsedNode;
}

interface CheckedSymbol {
	readonly flags: number;
	readonly declarations: readonly DeclarationHandle[];
	readonly valueDeclaration?: DeclarationHandle;
}

interface ResolvedSymbol {
	readonly checked: CheckedSymbol;
	readonly flags: number;
	readonly declarations: readonly ParsedNode[];
	readonly valueDeclaration: ParsedNode | undefined;
}

interface HandleChecker {
	getSymbolAtLocation(node: ParsedNode): CheckedSymbol | undefined;
	getShorthandAssignmentValueSymbol(
		node: ParsedNode,
	): CheckedSymbol | undefined;
	getAliasedSymbol(symbol: CheckedSymbol): CheckedSymbol | undefined;
}

interface Program {
	getSourceFile(name: string): ParsedFile | undefined;
	getTypeChecker(): HandleChecker;
}

interface Host {
	getSourceFile(name: string): ParsedFile | undefined;
}

interface ProgramOptions {
	readonly allowJs?: boolean;
	readonly noEmit?: boolean;
	readonly noLib?: boolean;
	readonly noResolve?: boolean;
}

type NodeTest = (node: ParsedNode) => boolean;

export interface CompilerModule {
	readonly isClassDeclaration: NodeTest;
	readonly isClassExpression: NodeTest;
	readonly isGetAccessorDeclaration: NodeTest;
	readonly isSetAccessorDeclaration: NodeTest;
	createProgram(
		roots: readonly string[],
		options: ProgramOptions,
		host: Host & { overlay?: ReadonlyMap<string, string> },
	): Program;
}

export function nodeChecker(program: Program) {
	const checker = program.getTypeChecker();
	const callerFiles = new Map<string, ParsedFile>();
	const resolved = new WeakMap<CheckedSymbol, ResolvedSymbol>();

	const toProgram = (node: ParsedNode): ParsedNode => {
		const callerFile = node.getSourceFile();
		const programFile = program.getSourceFile(callerFile.fileName);
		if (programFile === undefined || programFile === callerFile) return node;
		if (programFile.text !== callerFile.text)
			throw new Error(
				`${callerFile.fileName} differs between the caller and the program.`,
			);
		callerFiles.set(callerFile.fileName, callerFile);
		return programFile.getOrCreateNodeAtIndex(node.index);
	};
	const toCaller = (handle: DeclarationHandle): ParsedNode => {
		const node = handle.resolve();
		const callerFile = callerFiles.get(node.getSourceFile().fileName);
		return callerFile?.getOrCreateNodeAtIndex(node.index) ?? node;
	};
	const resolveSymbol = (
		checked: CheckedSymbol | undefined,
	): ResolvedSymbol | undefined => {
		if (checked === undefined) return undefined;
		const known = resolved.get(checked);
		if (known) return known;
		const symbol = {
			checked,
			flags: checked.flags,
			declarations: checked.declarations.map(toCaller),
			valueDeclaration:
				checked.valueDeclaration && toCaller(checked.valueDeclaration),
		};
		resolved.set(checked, symbol);
		return symbol;
	};

	return {
		getSymbolAtLocation: (node: ParsedNode) =>
			resolveSymbol(checker.getSymbolAtLocation(toProgram(node))),
		getShorthandAssignmentValueSymbol: (node: ParsedNode) =>
			resolveSymbol(checker.getShorthandAssignmentValueSymbol(toProgram(node))),
		getAliasedSymbol: (symbol: ResolvedSymbol) =>
			resolveSymbol(checker.getAliasedSymbol(symbol.checked)),
	};
}

export function withNodeChecker(compiler: CompilerModule) {
	return (
		...[roots, options, host]: Parameters<CompilerModule["createProgram"]>
	) => {
		const overlay = new Map<string, string>();
		for (const name of roots) {
			const file = host.getSourceFile(name);
			if (file) overlay.set(name, file.text);
		}
		const program = compiler.createProgram(roots, options, {
			...host,
			overlay,
		});
		const checker = nodeChecker(program);
		return { ...program, getTypeChecker: () => checker };
	};
}

export function forOracles(compiler: CompilerModule) {
	return {
		createProgram: withNodeChecker(compiler),
		isClassLike: (node: ParsedNode) =>
			compiler.isClassDeclaration(node) || compiler.isClassExpression(node),
		isAccessor: (node: ParsedNode) =>
			compiler.isGetAccessorDeclaration(node) ||
			compiler.isSetAccessorDeclaration(node),
		normalizePath: (path: string) =>
			posix.normalize(path.replaceAll("\\", "/")),
	};
}

if (process.argv[1]?.includes("oracle-gaps")) {
	const packageRequire = createRequire(join(process.cwd(), "package.json"));
	const oraclesRequire = createRequire(
		packageRequire.resolve("@tanstack/oracles/package.json"),
	);
	const compiler: CompilerModule = oraclesRequire(
		"typescript-for-tanstack-oracles",
	);
	Object.assign(compiler, forOracles({ ...compiler }));
}
