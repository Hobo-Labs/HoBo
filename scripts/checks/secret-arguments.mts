const SECRET_VARIABLE =
	/\$\{?((?=[A-Za-z_])[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSPHRASE|API_KEY|CREDENTIALS?))\b/u;
const SECRET_EXPRESSION =
	/\$\{\{\s*(?:secrets\.[A-Za-z0-9_]+|github\.token)\s*\}\}/u;
const EXPRESSION_MAPPING_VALUE =
	/^\s*(?:-\s+)?[A-Za-z0-9_.-]+:\s*["']?\$\{\{\s*(?:secrets\.[A-Za-z0-9_]+|github\.token)\s*\}\}["']?\s*$/u;
const SHELL_BUILTINS = new Set([
	"printf",
	"echo",
	"test",
	"[",
	"[[",
	"export",
	"local",
	"readonly",
	"declare",
	"unset",
	"if",
	"then",
	"elif",
	"while",
	"until",
	"case",
	"!",
]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;

export type SecretArgumentFinding = Readonly<{
	line: number;
	message: string;
}>;

function joinContinuations(
	lines: readonly string[],
): readonly Readonly<{ line: number; text: string }>[] {
	const joined: { line: number; text: string }[] = [];
	let pending: { line: number; text: string } | undefined;
	lines.forEach((text, index) => {
		const current = pending ?? { line: index + 1, text: "" };
		const continues = /\\\s*$/u.test(text);
		current.text += continues ? text.replace(/\\\s*$/u, " ") : text;
		if (continues) {
			pending = current;
			return;
		}
		joined.push(current);
		pending = undefined;
	});
	if (pending) joined.push(pending);
	return joined;
}

function withoutProcessSubstitutions(text: string): string {
	let result = "";
	let depth = 0;
	for (let index = 0; index < text.length; index++) {
		if (depth === 0 && text.startsWith("<(", index)) {
			depth = 1;
			index++;
			continue;
		}
		if (depth > 0) {
			if (text[index] === "(") depth++;
			if (text[index] === ")") depth--;
			continue;
		}
		result += text[index];
	}
	return result;
}

function commandWord(
	segment: string,
): Readonly<{ word: string; rest: string }> | undefined {
	let rest = segment.trimStart().replace(/^["'({]+/u, "");
	for (;;) {
		const word = /^\S+/u.exec(rest)?.[0];
		if (word === undefined) return undefined;
		if (!ASSIGNMENT.test(word)) return { word, rest };
		rest = rest.slice(word.length).trimStart();
	}
}

function secretArgumentInCommand(text: string): string | undefined {
	const command = withoutProcessSubstitutions(
		text.replace(/^\s*(?:-\s+)?run:\s*[|>]?[-+]?/u, ""),
	);
	for (const segment of command.split(/\|\||&&|\||;|\$\(|`/u)) {
		const command = commandWord(segment);
		if (command === undefined || SHELL_BUILTINS.has(command.word)) continue;
		const secret = SECRET_VARIABLE.exec(command.rest);
		if (secret) return secret[1];
	}
	return undefined;
}

export function secretArgumentFindings(
	text: string,
	kind: "workflow" | "shell",
): readonly SecretArgumentFinding[] {
	const findings: SecretArgumentFinding[] = [];
	for (const { line, text: command } of joinContinuations(
		text.replaceAll("\r\n", "\n").split("\n"),
	)) {
		if (/^\s*#/u.test(command)) continue;
		if (
			kind === "workflow" &&
			SECRET_EXPRESSION.test(command) &&
			!EXPRESSION_MAPPING_VALUE.test(command)
		)
			findings.push({
				line,
				message:
					"a secret expression is interpolated into a script or argument; map it to a step env variable and read that",
			});
		const secret = secretArgumentInCommand(command);
		if (secret !== undefined)
			findings.push({
				line,
				message: `$${secret} is expanded on a command line, where process listings show it; pass it on standard input, a header file (-H @<(printf ...)) or the command's environment`,
			});
	}
	return findings;
}
