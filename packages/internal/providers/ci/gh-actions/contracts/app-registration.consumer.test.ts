import { expect, it } from "vitest";
import {
	AppRegistrationOwnerMismatchError,
	createAppRegistration,
} from "../src/app-registration.js";
import {
	loadPackagePact,
	pactWorlds,
	requestLine,
} from "../test/support/pact-world.js";

const pact = loadPackagePact("app-registration-boundary.pact.json");
const actor = { accountId: "example", subject: "user" };

function registrationOver(fetchImpl: typeof fetch, ownerId?: number) {
	const pending = new Set<string>();
	return createAppRegistration({
		appId: 42,
		expectedGithubOwnerId: ownerId,
		verifyConvertedApp: ownerId === undefined ? undefined : async () => {},
		states: {
			async issue(digest) {
				pending.add(digest);
			},
			async consume(digest) {
				return pending.delete(digest);
			},
		},
		authority: {
			async authorize() {
				return true;
			},
			async verifyInstallationAdmin() {
				return true;
			},
		},
		vault: { async saveApp() {}, async bindInstallation() {} },
		fetch: fetchImpl,
		github: {
			appRequest: (path) => fetchImpl(new URL(path, "https://api.github.com")),
			async request() {
				throw new Error("unmatched interaction");
			},
		},
	});
}

it("executes manifest conversion and app installation identity contract through shipped callbacks", async () => {
	expect(pact.interactions).toHaveLength(6);
	const worlds = pactWorlds();
	const world = worlds.open(pact);
	const registration = registrationOver(world.fetchImpl);
	expect(
		await registration.completeRegistration(
			actor,
			await registration.begin(actor, "register"),
			"test-code",
		),
	).toEqual({ appId: 42 });
	expect(
		await registration.completeInstallation(
			actor,
			await registration.begin(actor, "install"),
			88,
		),
	).toEqual({ installationId: 88 });

	const pinned = registrationOver(world.fetchImpl, 7);
	for (const code of ["code", "safe-code"])
		expect(
			await pinned.completeRegistration(
				actor,
				await pinned.begin(actor, "register"),
				code,
			),
		).toEqual({ appId: 42 });
	for (const code of ["other-owner-code", "organization-code"])
		await expect(
			pinned.completeRegistration(
				actor,
				await pinned.begin(actor, "register"),
				code,
			),
		).rejects.toBeInstanceOf(AppRegistrationOwnerMismatchError);

	expect(world.calls.map(requestLine)).toEqual(
		pact.interactions.map((interaction) => requestLine(interaction.request)),
	);
	worlds.assertHonoured();
});

it("reports a conversion request the pact does not record", async () => {
	const world = pactWorlds().open(pact);
	const registration = registrationOver(world.fetchImpl);
	await registration
		.completeRegistration(
			actor,
			await registration.begin(actor, "register"),
			"unrecorded-code",
		)
		.catch(() => undefined);
	expect(world.fidelityViolations().map((violation) => violation.kind)).toEqual(
		["unmatched-path"],
	);
});
