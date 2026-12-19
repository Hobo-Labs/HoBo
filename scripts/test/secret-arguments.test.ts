import assert from "node:assert/strict";
import { secretArgumentFindings } from "../checks/secret-arguments.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

const lines = (text: string, kind: "workflow" | "shell" = "workflow") =>
	secretArgumentFindings(text, kind).map((finding) => finding.line);

describe("secret arguments in workflows and scripts", () => {
	it("flags a secret variable expanded on an external command line", () => {
		assert.deepEqual(
			lines(
				[
					"        run: |",
					'          above="$(curl -fsS -H "Authorization: Bearer $GH_TOKEN" \\',
					'            "$GITHUB_API_URL/pulls" | jq length)"',
					'          deploy-tool --api-key "${API_KEY}"',
					'          tool --password "$DB_PASSWORD"',
				].join("\n"),
			),
			[2, 4, 5],
		);
	});

	it("flags a secret expression interpolated into a script", () => {
		assert.deepEqual(
			lines(
				'        run: echo "${{ secrets.GITHUB_TOKEN }}" | docker login ghcr.io --password-stdin',
			),
			[1],
		);
		assert.deepEqual(lines("          args: --token ${{ github.token }}"), [1]);
	});

	it("accepts secrets passed on standard input, a header file or the environment", () => {
		assert.deepEqual(
			lines(
				[
					"        env:",
					"          GH_TOKEN: ${{ github.token }}",
					"          GHCR_TOKEN: '${{ secrets.GITHUB_TOKEN }}'",
					"        run: |",
					'          printf \'%s\' "$GHCR_TOKEN" | docker login ghcr.io -u "$GITHUB_ACTOR" --password-stdin',
					'          curl -fsS -H @<(printf \'Authorization: Bearer %s\\n\' "$GH_TOKEN") "$URL"',
					'          [ -n "${GH_TOKEN:-}" ] && GH_TOKEN="$GH_TOKEN" gh api user',
					'          token="${INPUT_TOKEN}"',
					'          # curl -H "Authorization: Bearer $GH_TOKEN"',
				].join("\n"),
			),
			[],
		);
	});

	it("applies the same command-line rule to shell scripts", () => {
		assert.deepEqual(
			lines(
				'npm publish --otp "$NPM_TOKEN"\necho "$NPM_TOKEN" | login',
				"shell",
			),
			[1],
		);
		assert.deepEqual(lines('echo "${{ secrets.X }}"', "shell"), []);
	});
});
