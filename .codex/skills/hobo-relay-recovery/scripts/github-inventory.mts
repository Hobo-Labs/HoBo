import {
	discoverGithub,
	githubFailure,
	payload,
	type GithubDiscovery,
} from "./github-discovery.mts";
import { previousActivity, inventorySchema } from "./github-registration.mts";
import { parseTarget, type GithubTarget } from "./github-target.mts";

const connector = "chatgpt-codex-connector";
const canonical = "hobo-ci";

export async function inventory(
	target: GithubTarget,
	signal: AbortSignal,
	send: typeof fetch = fetch,
): Promise<GithubDiscovery> {
	if (!parseTarget(target))
		return { state: "unknown", code: "GITHUB_INVALID_TARGET", complete: false };
	const { repo, ownerType, slug, appOwner } = target;
	const name = slug ?? canonical;
	const mismatch = {
		state: "unknown",
		code: "GITHUB_IDENTITY_MISMATCH",
		complete: false,
	} as const;
	if (name.toLowerCase() === connector) return mismatch;
	const read = (path: string, signal: AbortSignal) => {
		signal.throwIfAborted();
		return send("https://api.github.com" + path, {
			method: "GET",
			redirect: "error",
			cache: "no-store",
			signal,
			headers: {
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2026-03-10",
			},
		});
	};
	const json = async (path: string, deadline: AbortSignal) =>
		payload(await read(path, deadline), deadline);
	const deadline = () => AbortSignal.any([signal, AbortSignal.timeout(9000)]);
	let registration: ReturnType<typeof inventorySchema.parse> | undefined;
	try {
		registration = inventorySchema.parse(
			await json("/apps/" + name, deadline()),
		);
		if (
			registration.slug.toLowerCase() !== name.toLowerCase() ||
			(appOwner &&
				registration.owner.login.toLowerCase() !== appOwner.toLowerCase()) ||
			(target.organizationRunners &&
				registration.permissions?.organization_self_hosted_runners !== "write")
		)
			return mismatch;
	} catch (error) {
		const failure = githubFailure(error, signal);
		if (
			failure.code !== "GITHUB_NOT_VISIBLE" ||
			appOwner ||
			slug?.toLowerCase() === canonical
		)
			return failure;
	}
	const result = await discoverGithub({
		repo,
		ownerType,
		signal,
		app: registration
			? {
					id: String(registration.id),
					slug: registration.slug,
					clientId: registration.client_id,
				}
			: slug
				? { slug }
				: undefined,
		includeAlternatives: !slug && !appOwner,
		allowViewerFallback: true,
		inventory: read,
	});
	const previous =
		registration &&
		[
			"GITHUB_DENIED",
			"GITHUB_NOT_VISIBLE",
			"GITHUB_INCOMPLETE",
			"GITHUB_APP_UNKNOWN",
		].includes(result.code)
			? await previousActivity(repo, registration, json, deadline()).catch(
					() => undefined,
				)
			: undefined;
	if (signal.aborted)
		return { state: "unknown", code: "GITHUB_CANCELLED", complete: false };
	return {
		...result,
		registration:
			registration && result.code !== "GITHUB_IDENTITY_MISMATCH"
				? {
						owner: registration.owner.login,
						kind: registration.owner.type,
						slug: registration.slug,
						id: String(registration.id),
						clientId: registration.client_id,
					}
				: undefined,
		previous,
		candidates: result.candidates?.filter(
			(app) => app.slug.toLowerCase() !== connector,
		),
	};
}
