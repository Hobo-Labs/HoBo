import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export type Pull = Readonly<{
	number: number;
	title: string;
	branch: string;
	base: string;
	head: string;
	draft: boolean;
}>;

export type Stack = Readonly<{ bottom: Pull; layers: readonly Pull[] }>;

export type Plan = Readonly<{
	bottom: Pull;
	fold: readonly Pull[];
	held: readonly Pull[];
}>;

export type MergeMethod = "merge" | "squash";

export type Gh = Readonly<{
	pulls(): Pull[];
	mergeMethod(): MergeMethod;
	signoff(sha: string): string;
	merge(
		pull: Pull,
		head: string,
		method: MergeMethod,
		title: string,
		message: string,
	): string | undefined;
	enqueue(pull: Pull, method: MergeMethod): void;
	sleep(ms: number): void;
}>;

export function stacks(pulls: readonly Pull[], trunk = "main"): Stack[] {
	const children = new Map<string, Pull[]>();
	for (const pull of pulls)
		children.set(pull.base, [...(children.get(pull.base) ?? []), pull]);
	return pulls
		.filter((pull) => pull.base === trunk)
		.sort((a, b) => a.number - b.number)
		.map((bottom) => {
			const layers: Pull[] = [];
			const seen = new Set([bottom.branch]);
			let top = bottom;
			for (;;) {
				const next = children.get(top.branch) ?? [];
				const only = next[0];
				if (next.length !== 1 || !only || seen.has(only.branch)) break;
				seen.add(only.branch);
				layers.push(only);
				top = only;
			}
			return { bottom, layers };
		});
}

export function plan(stack: Stack, maxLayers = Number.POSITIVE_INFINITY): Plan {
	if (stack.bottom.draft)
		return { bottom: stack.bottom, fold: [], held: stack.layers };
	const ready = stack.layers.findIndex((layer) => layer.draft);
	const end = Math.min(
		ready === -1 ? stack.layers.length : ready,
		Math.max(0, Math.floor(maxLayers)),
	);
	return {
		bottom: stack.bottom,
		fold: stack.layers.slice(0, end),
		held: stack.layers.slice(end),
	};
}

export function describe(plans: readonly Plan[]): string {
	return plans
		.map(({ bottom, fold, held }) =>
			[
				`#${bottom.number} ${bottom.draft ? "(draft, waiting)" : "lands"} with ${fold.length} folded layer(s)`,
				fold.length
					? `  fold #${fold[0]?.number}..#${fold.at(-1)?.number}`
					: "",
				held.length
					? `  held from #${held[0]?.number} (${held.length} layer(s) behind a draft)`
					: "",
			]
				.filter(Boolean)
				.join("\n"),
		)
		.join("\n");
}

function attempt<T>(gh: Gh, action: () => T | undefined): T | undefined {
	for (const delay of [0, 2000, 5000, 10000, 20000]) {
		if (delay) gh.sleep(delay);
		const result = action();
		if (result !== undefined) return result;
	}
	return undefined;
}

export function land(
	gh: Gh,
	options: Readonly<{
		apply: boolean;
		only?: number | undefined;
		maxLayers?: number | undefined;
	}>,
): string[] {
	const plans = stacks(gh.pulls())
		.filter(
			(stack) =>
				options.only === undefined ||
				[stack.bottom, ...stack.layers].some(
					(pull) => pull.number === options.only,
				),
		)
		.map((stack) => plan(stack, options.maxLayers));
	const report = [describe(plans)];
	if (!options.apply) return report;
	const method = gh.mergeMethod();
	for (const { bottom, fold } of plans) {
		if (bottom.draft) continue;
		const folded = [...fold].reverse();
		let carried: string[] = [];
		let stopped = false;
		for (const [index, layer] of folded.entries()) {
			const below = folded[index + 1] ?? bottom;
			carried = [`#${layer.number} ${layer.title}`, ...carried];
			const message = [...carried, "", gh.signoff(layer.head)].join("\n");
			const result = attempt(gh, () =>
				gh.merge(
					layer,
					layer.head,
					method,
					`${layer.title} (#${layer.number})`,
					message,
				),
			);
			if (result === undefined) {
				report.push(
					`stopped: #${layer.number} would not merge into ${below.branch}; #${bottom.number} was not queued`,
				);
				stopped = true;
				break;
			}
			const next = folded[index + 1];
			if (next) folded[index + 1] = { ...next, head: result };
		}
		if (stopped) continue;
		try {
			gh.enqueue(bottom, method);
			report.push(
				`queued #${bottom.number} (${method}) carrying ${fold.length} folded layer(s)`,
			);
		} catch (error) {
			report.push(
				`folded ${fold.length} layer(s) into #${bottom.number}; queueing failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
			);
		}
	}
	return report;
}

type Run = (command: string, ...args: string[]) => string;

function parsePulls(text: string): Pull[] {
	const rows = JSON.parse(text);
	if (!Array.isArray(rows)) throw new Error("Expected a list of pull requests");
	return rows.map((row) => ({
		number: Number(row.number),
		title: String(row.title),
		branch: String(row.head?.ref),
		base: String(row.base?.ref),
		head: String(row.head?.sha),
		draft: row.draft === true,
	}));
}

export function github(run: Run, repo: string): Gh {
	const api = (...args: string[]) => run("gh", "api", ...args);
	return {
		pulls() {
			const all: Pull[] = [];
			for (let page = 1; ; page++) {
				const rows = parsePulls(
					api(`repos/${repo}/pulls?state=open&per_page=100&page=${page}`),
				);
				all.push(...rows);
				if (rows.length < 100) return all;
			}
		},
		mergeMethod() {
			return api(`repos/${repo}`, "--jq", ".allow_merge_commit").trim() ===
				"true"
				? "merge"
				: "squash";
		},
		signoff(sha) {
			const author = api(
				`repos/${repo}/commits/${sha}`,
				"--jq",
				'.commit.author | "\\(.name) <\\(.email)>"',
			).trim();
			return `Signed-off-by: ${author}`;
		},
		merge(pull, head, method, title, message) {
			try {
				return api(
					"-X",
					"PUT",
					`repos/${repo}/pulls/${pull.number}/merge`,
					"-f",
					`merge_method=${method}`,
					"-f",
					`sha=${head}`,
					"-f",
					`commit_title=${title}`,
					"-f",
					`commit_message=${message}`,
					"--jq",
					".sha",
				).trim();
			} catch {
				return undefined;
			}
		},
		enqueue(pull, method) {
			try {
				run(
					"gh",
					"pr",
					"merge",
					String(pull.number),
					"--repo",
					repo,
					"--auto",
					`--${method}`,
				);
			} catch {
				api(
					"-X",
					"PUT",
					`repos/${repo}/pulls/${pull.number}/ccr/auto_merge`,
					"-f",
					`merge_method=${method}`,
				);
			}
		},
		sleep(ms) {
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
		},
	};
}

export function parseArgs(args: readonly string[]) {
	let apply = false;
	let only: number | undefined;
	let maxLayers: number | undefined;
	let repo = "Hobo-Labs/HoBo";
	for (const arg of args) {
		const [flag, value] = arg.split("=", 2);
		if (arg === "--apply") apply = true;
		else if (flag === "--pr" && value?.match(/^[1-9]\d*$/u))
			only = Number(value);
		else if (flag === "--max" && value?.match(/^[1-9]\d*$/u))
			maxLayers = Number(value);
		else if (flag === "--repo" && value?.match(/^[\w.-]+\/[\w.-]+$/u))
			repo = value;
		else
			throw new Error(
				"Usage: node scripts/dev/land-stacks.mts [--pr=N] [--max=N] [--repo=owner/name] [--apply]",
			);
	}
	return { apply, only, maxLayers, repo };
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const { repo, ...options } = parseArgs(process.argv.slice(2));
	const run: Run = (command, ...args) =>
		execFileSync(command, args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 256 * 1024 * 1024,
		});
	for (const line of land(github(run, repo), options)) console.log(line);
}
