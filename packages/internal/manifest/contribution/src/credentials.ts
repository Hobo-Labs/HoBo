import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonValue,
} from "@hobo/core/json";
import { JWT_DETECTOR, PRIVATE_KEY_DETECTOR } from "@hobo/redaction";
import {
	containsProviderCredential,
	DATABASE_CREDENTIAL_URL,
	PREFIXED_ACCESS_TOKEN,
} from "@hobo/secrets-locators/credential-patterns";

export type AppProblem = Readonly<{ path: string; message: string }>;

const DEEPEST = 16;

export const assignedSecretPatterns = [
	/:\/\/[^\s/@]{1,300}@/,
	/\bbearer\s{1,8}(?=\S{0,200}\d)\S{8}/i,
	/(?:password|secret|token)["']?\s{0,8}[:=]\s{0,8}["']?(?!owner:\/\/)(?=[^\s"']{0,200}\d)[^\s"']{6}/i,
	/key["']?\s{0,8}[:=]\s{0,8}["']?(?!owner:\/\/)(?=[^\s"']{0,200}\d)[^\s"']{8}/i,
];

const credentialPatterns = [
	PREFIXED_ACCESS_TOKEN,
	DATABASE_CREDENTIAL_URL,
	/\b(?:ASIA[A-Z0-9]{16}|AIza[\w-]{35}|npm_[A-Za-z0-9]{36})/,
	...assignedSecretPatterns,
	JWT_DETECTOR,
	PRIVATE_KEY_DETECTOR,
];

const looksSecret = (text: string) =>
	containsProviderCredential(text) ||
	credentialPatterns.some((pattern) => text.search(pattern) !== -1);

const leaked = (path: string): AppProblem => ({
	path,
	message:
		"looks like a credential; keep it in the owner store and write owner://NAME here",
});

export function credentialProblems(document: JsonValue): AppProblem[] {
	const problems: AppProblem[] = [];
	const visit = (value: JsonValue, path: string, depth: number): void => {
		if (isJsonString(value)) {
			if (looksSecret(value)) problems.push(leaked(path));
			return;
		}
		if (!isJsonArray(value) && !isJsonObject(value)) return;
		if (depth === DEEPEST) {
			problems.push({ path, message: "is nested too deeply" });
			return;
		}
		for (const [key, child] of Object.entries(value)) {
			if (looksSecret(key)) problems.push(leaked(path));
			else visit(child, `${path}/${key}`, depth + 1);
		}
	};
	visit(document, "", 0);
	return problems;
}
