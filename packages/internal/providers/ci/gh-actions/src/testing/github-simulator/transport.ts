import { type GithubTransport, githubApiUrl } from "../../github.js";
import type { GithubSimulator } from "./simulator.js";

export type SimulatorTransportOptions = Readonly<{
	allowOrganizationRunnersRefusedInProduction?: boolean;
}>;

const ORGANIZATION_RUNNERS =
	/^\/orgs\/[A-Za-z0-9-]+\/actions\/runners(?:\/generate-jitconfig|\/\d+|\?per_page=100)?$/;

export function simulatorTransport(
	sim: GithubSimulator,
	options: SimulatorTransportOptions = {},
): GithubTransport {
	const accepted = (path: string): string => {
		if (
			options.allowOrganizationRunnersRefusedInProduction === true &&
			ORGANIZATION_RUNNERS.test(path)
		)
			return path;
		const url = new URL(githubApiUrl(path));
		return `${url.pathname}${url.search}`;
	};
	return {
		request: async (
			_installationId,
			path,
			method = "GET",
			body,
			ifNoneMatch,
		) => {
			const headers = new Headers({
				authorization: "Bearer simulator-installation-token",
				accept: "application/vnd.github+json",
			});
			if (ifNoneMatch !== undefined) headers.set("if-none-match", ifNoneMatch);
			return sim.fetch(`${sim.baseUrl}${accepted(path)}`, {
				method,
				headers,
				body: body ?? null,
			});
		},
	};
}
