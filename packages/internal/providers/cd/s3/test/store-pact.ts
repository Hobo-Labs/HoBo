import type { Digest } from "@hobo/cd-core";
import { digestHex, sha256Digest } from "@hobo/cd-core/artifacts";
import { bytesOf } from "@hobo/cd-core/testing/artifacts";
import {
	type PactInteraction,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type ChaosInjection,
	type ChaosTransport,
	chaosTransport,
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { expect } from "vitest";
import s3PactJson from "../contracts/artifacts.pact.json" with { type: "json" };

export const S3_PACT = parsePactDocument(
	s3PactJson,
	"contracts/artifacts.pact.json",
);

export const STORE_SUITE_CREDENTIALS = {
	accessKeyId: "AKIDEXAMPLE",
	secretAccessKey: "s3cr3t-AKIA-never-logged-0123456789",
	sessionToken: "session-token-never-logged",
} as const;

export function signedByStoreSuite(interaction: PactInteraction): boolean {
	return Object.entries(interaction.request.headers ?? {}).some(
		([name, value]) =>
			name.toLowerCase() === "x-amz-security-token" &&
			value === STORE_SUITE_CREDENTIALS.sessionToken,
	);
}

export const BLOB_TEXT = {
	component: "component bytes v1",
	same: "same",
	pristine: "pristine",
	repairable: "repairable",
	"short-lived": "short-lived",
	x: "x",
	audited: "audited",
	refused: "refused",
	large: "a payload larger than sixteen bytes",
	one: "one",
	two: "two",
	three: "three",
	four: "four",
	five: "five",
} as const;

export type BlobLabel = keyof typeof BLOB_TEXT;

const LABELS = Object.keys(BLOB_TEXT) as BlobLabel[];

export const blobPath = (label: BlobLabel) =>
	`/hobo-artifacts/blobs/sha256/${digestHex(sha256Digest(bytesOf(BLOB_TEXT[label])))}`;

const put = (label: BlobLabel) => `PUT ${blobPath(label)}`;
const get = (label: BlobLabel) => `GET ${blobPath(label)}`;
const head = (label: BlobLabel) => `HEAD ${blobPath(label)}`;
const LIST = "GET /hobo-artifacts?list-type=2&prefix=blobs%2Fsha256%2F";
const RECORDED_PUTS = LABELS.filter((label) => label !== "large");

function labelOf(digest: Digest): BlobLabel {
	const label = LABELS.find(
		(candidate) => sha256Digest(bytesOf(BLOB_TEXT[candidate])) === digest,
	);
	if (label === undefined)
		throw new Error(`the S3 pact records no blob for ${digest}`);
	return label;
}

export function storeLifecycle(initial: string): PactLifecycle {
	return {
		initial,
		created: "component stored",
		creates: RECORDED_PUTS.map(put),
		identity: "client-supplied",
		answers: {
			empty: {
				[put("repairable")]:
					"put the repairable blob with a conditional create",
			},
			"component stored": { [LIST]: "list the stored component blob" },
			"same stored": {
				[put("same")]: "put the same blob that already exists",
			},
			"pristine tampered": {
				[get("pristine")]: "get the pristine blob tampered with at rest",
			},
			"repairable tampered": {
				[get("repairable")]: "get the repairable blob tampered with at rest",
			},
			"repairable stored": {
				[get("repairable")]: "get the stored repairable blob",
			},
			"short-lived deleted": {
				[get("short-lived")]: "get the missing short-lived blob",
				[head("short-lived")]: "check the missing short-lived blob",
				[LIST]: "list no blobs",
			},
			"five stored": { [LIST]: "list five blobs, first page" },
		},
		transitions: {
			...Object.fromEntries(
				RECORDED_PUTS.map((label) => [put(label), `${label} stored`]),
			),
			[`DELETE ${blobPath("short-lived")}`]: "short-lived deleted",
			[`DELETE ${blobPath("audited")}`]: "audited deleted",
		},
	};
}

const PINNED_SOURCE =
	"GET /publisher-outputs/checkout/app.bin?versionId=old%2B%2F%3D";

export type SourceState = "pinned" | "denied" | "deleted" | "moved";

export function sourceLifecycle(initial: SourceState): PactLifecycle {
	return {
		initial,
		created: "pinned",
		creates: [],
		identity: "client-supplied",
		answers: {
			pinned: { [PINNED_SOURCE]: "read the pinned release binary version" },
			denied: {
				[PINNED_SOURCE]:
					"refuse the pinned release binary version without s3:GetObjectVersion",
			},
			deleted: {
				[PINNED_SOURCE]: "report the pinned release binary version as deleted",
			},
			moved: {
				[PINNED_SOURCE]:
					"redirect the pinned release binary version to another endpoint",
			},
		},
		transitions: {},
	};
}

function lowered(headers: Readonly<Record<string, string>> | undefined) {
	return new Map(
		Object.entries(headers ?? {}).map(([name, value]) => [
			name.toLowerCase(),
			value,
		]),
	);
}

function sameHeaders(
	recorded: Readonly<Record<string, string>> | undefined,
	sent: Readonly<Record<string, string>> | undefined,
): boolean {
	const actual = lowered(sent);
	return [...lowered(recorded)].every(
		([name, value]) => actual.get(name) === value,
	);
}

export type StoreReplay = Readonly<{
	chaos: ChaosTransport;
	world: () => PactWorld;
	tamper: (digest: Digest) => void;
}>;

export type StoreReplays = Readonly<{
	open(faults?: readonly ChaosInjection[]): StoreReplay;
	source(initial?: SourceState): PactWorld;
	assertHonoured(): void;
	assertEveryRequestSent(): void;
}>;

export function storeReplays(): StoreReplays {
	const worlds: PactWorld[] = [];
	const opened: Array<Readonly<{ chaos: ChaosTransport; faults: number }>> = [];
	const sent: PactWorld["calls"][number][] = [];
	const register = (lifecycle: PactLifecycle) => {
		const world = pactBackedTransport(S3_PACT, { lifecycle });
		worlds.push(world);
		return world;
	};
	const openWorld = (initial: string) => register(storeLifecycle(initial));
	return {
		open(faults = []) {
			let world = openWorld("empty");
			const chaos = chaosTransport(
				(request) => world.transport(request),
				faults,
			);
			opened.push({ chaos, faults: faults.length });
			return {
				chaos,
				world: () => world,
				tamper: (digest) => {
					world = openWorld(`${labelOf(digest)} tampered`);
				},
			};
		},
		source(initial = "pinned") {
			return register(sourceLifecycle(initial));
		},
		assertHonoured() {
			for (const world of worlds.splice(0)) {
				expect(world.countUnmatched()).toBe(0);
				expect(world.fidelityViolations()).toEqual([]);
				sent.push(...world.calls);
			}
			for (const { chaos, faults } of opened.splice(0))
				expect(chaos.fired).toHaveLength(faults);
		},
		assertEveryRequestSent() {
			const unsent = S3_PACT.interactions
				.filter(signedByStoreSuite)
				.filter(
					(interaction) =>
						!sent.some(
							(call) =>
								call.method === interaction.request.method &&
								call.path === interaction.request.path &&
								sameHeaders(interaction.request.headers, call.headers),
						),
				)
				.map((interaction) => interaction.description);
			expect(unsent).toEqual([]);
		},
	};
}
