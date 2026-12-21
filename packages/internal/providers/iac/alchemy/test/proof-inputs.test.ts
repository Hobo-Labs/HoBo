import { expect, it } from "vitest";
import { proofLock } from "../model/diagnostic-inputs.mts";

const lock = `lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      compiler: 1

  packages/model:
    dependencies:
      domain: 1

  packages/app:
    devDependencies:
      driver: 2

packages:

  domain@1:
    resolution: {integrity: abc}

snapshots:

  domain@1: {}
`;
const projected = (text: string) =>
	proofLock(text, new Set([".", "packages/model"]));
it("ignores only unrelated workspace importer changes", () => {
	expect(projected(lock)).toEqual(
		projected(lock.replace("driver: 2", "driver: 3")),
	);
	for (const entry of [
		"compiler: 1",
		"domain: 1",
		"integrity: abc",
		"domain@1: {}",
		"lockfileVersion",
	]) {
		expect(projected(lock)).not.toEqual(
			projected(lock.replace(entry, `${entry}x`)),
		);
	}
});
it("retains the whole lock when the selected importer or layout cannot be verified", () => {
	for (const text of [
		lock.replace("packages/model", "packages/missing"),
		lock.replace("packages/app", "packages/model"),
		lock.replace("packages:", "other:"),
	]) {
		expect(projected(text)).toEqual(text);
	}
});
