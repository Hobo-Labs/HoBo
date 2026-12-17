import {
	discoverGithub,
	type GithubDiscovery,
	type GithubDiscoveryOptions,
} from "./github-discovery.mts";

type Target = Pick<GithubDiscoveryOptions, "repo" | "ownerType"> & {
	slug?: string;
};
const connector = "chatgpt-codex-connector";

export async function inventory(
	target: Target,
	signal: AbortSignal,
	send: typeof fetch = fetch,
): Promise<GithubDiscovery> {
	const { repo, ownerType, slug } = target;
	if (slug?.toLowerCase() === connector)
		return {
			state: "unknown",
			code: "GITHUB_IDENTITY_MISMATCH",
			complete: false,
		};
	const result = await discoverGithub({
		repo,
		ownerType,
		signal,
		app: slug ? { slug } : undefined,
		allowViewerFallback: true,
		inventory: (path, signal) =>
			send("https://api.github.com" + path, {
				method: "GET",
				redirect: "error",
				cache: "no-store",
				signal,
				headers: {
					Accept: "application/vnd.github+json",
					"X-GitHub-Api-Version": "2026-03-10",
				},
			}),
	});
	if (!result.candidates) return result;
	return {
		...result,
		candidates: result.candidates.filter(
			(app) => app.slug.toLowerCase() !== connector,
		),
	};
}
