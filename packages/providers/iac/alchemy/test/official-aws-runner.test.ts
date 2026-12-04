import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
	awsEmulatorRunArgs,
	awsEmulatorStreamRunArgs,
	awsEmulatorStreamStartArgs,
	prepareAwsEmulatorImage,
	streamAwsEmulatorPackage,
} from "./aws-emulator-container.mts";

it("stages the verified emulator for a Docker daemon without the runner's filesystem", () => {
	const directory = mkdtempSync(join(tmpdir(), "hobo-aws-context-test-"));
	try {
		const executable = join(directory, "verified-emulator");
		writeFileSync(executable, "fixture executable");
		const context = prepareAwsEmulatorImage(
			directory,
			executable,
			"base@sha256:abc",
		);
		expect(readFileSync(join(context, "aws-emulator"), "utf8")).toBe(
			"fixture executable",
		);
		expect(readFileSync(join(context, "Dockerfile"), "utf8")).toBe(
			"FROM base@sha256:abc\nCOPY --chmod=0755 aws-emulator /usr/local/bin/aws-emulator\n",
		);
		const args = awsEmulatorRunArgs("hobo-aws-test-fixture");
		expect(args).not.toContain("--mount");
		expect(args).toContain("--read-only");
		expect(args).toContain("--cap-drop");
		expect(args).toContain("ALL");
		expect(args).toContain("no-new-privileges");
		expect(args).toContain("/root:rw,noexec,nosuid,size=128m");
		expect(args).toContain("/tmp:rw,noexec,nosuid,size=128m");
		expect(args).toContain("127.0.0.1::9297");
		expect(args).toContain("hobo-aws-test-fixture");
		const shared = awsEmulatorRunArgs("fixture", {
			executable,
			image: "base@sha256:abc",
		});
		expect(shared).toContain("--mount");
		expect(shared).toContain(
			`type=bind,source=${executable},target=/usr/local/bin/aws-emulator,readonly`,
		);
		expect(shared).toContain("base@sha256:abc");
		expect(() =>
			awsEmulatorRunArgs("fixture", { executable: "/tmp/a,b", image: "base" }),
		).toThrow("cannot contain a comma");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("streams a verified package into a temporary container without building an image", async () => {
	const directory = mkdtempSync(join(tmpdir(), "hobo-aws-stream-test-"));
	const previousPath = process.env.PATH;
	const previousOutput = process.env.HOBO_TEST_STREAM_OUTPUT;
	try {
		const output = join(directory, "stream");
		writeFileSync(
			join(directory, "dpkg-deb"),
			"#!/bin/sh\nprintf 'package bytes'\n",
			{ mode: 0o700 },
		);
		writeFileSync(
			join(directory, "docker"),
			'#!/bin/sh\ncat > "$HOBO_TEST_STREAM_OUTPUT"\n',
			{ mode: 0o700 },
		);
		process.env.PATH = [directory, previousPath ?? ""].join(delimiter);
		process.env.HOBO_TEST_STREAM_OUTPUT = output;
		await streamAwsEmulatorPackage(join(directory, "verified.deb"), "fixture");
		expect(readFileSync(output, "utf8")).toBe("package bytes");
		const args = awsEmulatorStreamRunArgs("fixture", "base@sha256:abc");
		expect(args).toContain("/emulator:rw,exec,nosuid,size=2048m");
		expect(args).toContain("127.0.0.1::9297");
		expect(args).not.toContain("--mount");
		expect(awsEmulatorStreamStartArgs("fixture")).toContain(
			"/emulator/opt/aws-emulator/bin/aws-emulator",
		);
		writeFileSync(join(directory, "docker"), "#!/bin/sh\nexit 1\n", {
			mode: 0o700,
		});
		await expect(
			streamAwsEmulatorPackage(join(directory, "verified.deb"), "fixture"),
		).rejects.toThrow();
		writeFileSync(join(directory, "dpkg-deb"), "#!/bin/sh\nexec sleep 10\n", {
			mode: 0o700,
		});
		writeFileSync(
			join(directory, "docker"),
			'#!/bin/sh\ncat > "$HOBO_TEST_STREAM_OUTPUT"\n',
			{ mode: 0o700 },
		);
		await expect(
			streamAwsEmulatorPackage(join(directory, "verified.deb"), "fixture", 50),
		).rejects.toThrow("AWS emulator stream timed out");
	} finally {
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
		if (previousOutput === undefined)
			delete process.env.HOBO_TEST_STREAM_OUTPUT;
		else process.env.HOBO_TEST_STREAM_OUTPUT = previousOutput;
		rmSync(directory, { recursive: true, force: true });
	}
});

it.skipIf(process.platform !== "linux" || process.arch !== "x64")(
	"rejects an unverified emulator package before invoking Docker",
	() => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-aws-runner-test-"));
		try {
			const archive = join(directory, "invalid.deb");
			const marker = join(directory, "docker-called");
			writeFileSync(archive, "not the pinned package");
			writeFileSync(
				join(directory, "docker"),
				'#!/bin/sh\n: > "$HOBO_TEST_DOCKER_MARKER"\nexit 98\n',
				{ mode: 0o700 },
			);
			const result = spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					fileURLToPath(
						new URL("./run-official-aws-emulator.mts", import.meta.url),
					),
					"--streamed",
				],
				{
					encoding: "utf8",
					env: {
						...process.env,
						PATH: [directory, process.env.PATH ?? ""].join(delimiter),
						HOBO_AWS_EMULATOR_PACKAGE: archive,
						HOBO_TEST_DOCKER_MARKER: marker,
					},
					timeout: 30_000,
				},
			);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("AWS emulator package digest mismatch");
			expect(existsSync(marker)).toBe(false);
			const invalidSelection = spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					fileURLToPath(
						new URL("./run-official-aws-emulator.mts", import.meta.url),
					),
					"--test-file=../outside.test.ts",
				],
				{ encoding: "utf8" },
			);
			expect(invalidSelection.status).not.toBe(0);
			expect(invalidSelection.stderr).toContain(
				"Select at most one emulator test file",
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
