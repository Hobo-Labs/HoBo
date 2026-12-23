import {
	asObject,
	asText,
	githubHeaders,
	type JsonValue,
	parseJson,
} from "./runner-routing.mts";

export const REF_TREE_PATH = "README.md";
const REF_TREE_CONTENT =
	"This ref holds a HoBo CI record. The record is the commit message.\n";

type Fetch = typeof fetch;
type Call = Readonly<{ method: string; path: string; status: number }>;

async function call(
	input: Readonly<{ apiUrl: string; token: string; fetch: Fetch }>,
	calls: Call[],
	method: string,
	path: string,
	body?: JsonValue,
): Promise<{ status: number; json: JsonValue | undefined }> {
	const headers = githubHeaders(input.token);
	const init: RequestInit = {
		method,
		headers,
		signal: AbortSignal.timeout(10_000),
	};
	if (body !== undefined) {
		headers.set("content-type", "application/json");
		init.body = JSON.stringify(body);
	}
	const response = await input.fetch(
		`${input.apiUrl.replace(/\/$/u, "")}${path}`,
		init,
	);
	calls.push({ method, path, status: response.status });
	return { status: response.status, json: parseJson(await response.text()) };
}

function shaOf(json: JsonValue | undefined): string | undefined {
	return asText(asObject(json)?.sha);
}

export async function writeRefMessage(
	input: Readonly<{
		apiUrl: string;
		repository: string;
		token: string;
		fetch: Fetch;
		ref: string;
		message: string;
		treeSha?: string | undefined;
	}>,
): Promise<{ commitSha: string; treeSha: string; calls: readonly Call[] }> {
	const calls: Call[] = [];
	const git = `/repos/${input.repository}/git`;
	let treeSha = input.treeSha;
	if (!treeSha) {
		const tree = await call(input, calls, "POST", `${git}/trees`, {
			tree: [
				{
					path: REF_TREE_PATH,
					mode: "100644",
					type: "blob",
					content: REF_TREE_CONTENT,
				},
			],
		});
		treeSha = tree.status === 201 ? shaOf(tree.json) : undefined;
		if (!treeSha) throw new Error(`POST /git/trees answered ${tree.status}`);
	}
	const commit = await call(input, calls, "POST", `${git}/commits`, {
		message: input.message,
		tree: treeSha,
		parents: [],
	});
	const commitSha = commit.status === 201 ? shaOf(commit.json) : undefined;
	if (!commitSha)
		throw new Error(`POST /git/commits answered ${commit.status}`);
	const short = input.ref.replace(/^refs\//u, "");
	const moved = await call(input, calls, "PATCH", `${git}/refs/${short}`, {
		sha: commitSha,
		force: true,
	});
	if (moved.status !== 200) {
		if (moved.status !== 422 && moved.status !== 404)
			throw new Error(`PATCH /git/refs answered ${moved.status}`);
		const created = await call(input, calls, "POST", `${git}/refs`, {
			ref: input.ref,
			sha: commitSha,
		});
		if (created.status !== 201)
			throw new Error(`POST /git/refs answered ${created.status}`);
	}
	return { commitSha, treeSha, calls };
}
