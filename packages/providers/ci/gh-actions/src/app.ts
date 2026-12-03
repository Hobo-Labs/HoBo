import { bindle } from "@hobo/core/bindles";

export const ciGithubAppBindle = bindle("hobo-ci-github-app", (b) => ({
	app: b.api(),
}));
