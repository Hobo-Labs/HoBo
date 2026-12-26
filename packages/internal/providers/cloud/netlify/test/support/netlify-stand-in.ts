import { readFile } from "node:fs/promises";
import path from "node:path";
import {
	createOwnedOneTimeActionStore,
	createOwnerAuthority,
} from "@hobo/claims";
import type { HttpTransport } from "@hobo/core";
import { SecretValue } from "@hobo/manifest-bindings";
import { parseSecretRef } from "@hobo/secrets-locators";
import type { PactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import type {
	NetlifyLiveAdapterOptions,
	NetlifyTransport,
	ProcessRunner,
} from "../../src/index.js";
import { NETLIFY_EVIDENCE_CHECKED_AT } from "../../src/index.js";
import {
	LIVE_API_PACT,
	LIVE_ORIGIN_PACT,
	stateOfInteraction,
} from "./pact-live-run.js";

const HOUR = 3_600_000;
const START = Date.parse(`${NETLIFY_EVIDENCE_CHECKED_AT}T12:00:00.000Z`);
const OWNER_TOKEN = "FAKE-owner-token";
const PASSWORD = "FAKE-visitor-password";
const OWNER_TEAM = "FAKE-team-owner";

export type StandInBehaviour = {
	readonly consents?: boolean;
	readonly landing?: (siteName: string) => string;
	readonly claimingTeam?: string;
	readonly tokenSurvivesClaim?: boolean;
	readonly uploadsAreRefused?: boolean;
	readonly passwordSurvivesClaim?: boolean;
	readonly removedAfterMs?: number;
	readonly refusesDelete?: boolean;
	readonly omitsPassword?: boolean;
};

type StandInSite = {
	readonly id: string;
	readonly name: string;
	readonly deployId: string;
	readonly dropToken: string;
	readonly page: string;
	readonly createdAtMs: number;
	team?: string;
	deleted: boolean;
};

export function netlifyStandIn(behaviour: StandInBehaviour = {}) {
	const sites: StandInSite[] = [];
	const worlds: PactWorld[] = [];
	let ids = 0;
	const calls: string[] = [];
	const secrets = new Map<string, string>();
	const owners = createOwnerAuthority();
	let nowMs = START;
	let endClaim: () => void = () => undefined;
	const claimEnded = new Promise<void>((resolve) => {
		endClaim = resolve;
	});

	const exists = (site: StandInSite) =>
		!site.deleted &&
		(site.team !== undefined ||
			nowMs < site.createdAtMs + (behaviour.removedAfterMs ?? HOUR + 90_000));

	const runner: ProcessRunner = {
		async run(_argv, { cwd }) {
			const sequence = sites.length + 1;
			const site: StandInSite = {
				id: `FAKE-site-${sequence}`,
				name: `fake-name-${sequence}`,
				deployId: `FAKE-deploy-${sequence}`,
				dropToken: `FAKE-drop-token-${sequence}`,
				page: await readFile(path.join(cwd, "index.html"), "utf8"),
				createdAtMs: nowMs,
				deleted: false,
			};
			sites.push(site);
			calls.push("deploy");
			return {
				code: 0,
				stderr: "",
				stdout: JSON.stringify({
					site_id: site.id,
					site_url: `https://${site.name}.netlify.app`,
					deploy_id: site.deployId,
					claim_url: `https://app.netlify.com/drop/${site.name}#drop_token=${site.dropToken}`,
					claim_command: `netlify claim --site ${site.id} --token ${site.dropToken}`,
					...(behaviour.omitsPassword ? undefined : { password: PASSWORD }),
				}),
			};
		},
	};

	const statesOf = (site: StandInSite): readonly string[] => {
		const n = sites.indexOf(site) + 1;
		if (!exists(site)) return [`site ${n} is gone`];
		const claimed = site.team !== undefined;
		const locked =
			!behaviour.omitsPassword &&
			(!claimed || behaviour.passwordSurvivesClaim === true);
		return [
			`site ${n} exists`,
			site.team === OWNER_TEAM
				? `site ${n} belongs to the owner`
				: `site ${n} does not belong to the owner`,
			behaviour.refusesDelete
				? `site ${n} cannot be deleted`
				: `site ${n} can be deleted`,
			locked ? `site ${n} asks for a password` : `site ${n} is open`,
			...(!behaviour.uploadsAreRefused &&
			(!claimed || behaviour.tokenSurvivesClaim)
				? [`drop token ${n} works`]
				: []),
		];
	};

	const replay = (pact: PactDocument, active: readonly StandInSite[]) => {
		const states = new Set(["always", ...active.flatMap(statesOf)]);
		const world = pactBackedTransport({
			...pact,
			interactions: pact.interactions.filter(({ description }) =>
				states.has(stateOfInteraction(description)),
			),
		});
		worlds.push(world);
		return world.transport;
	};

	const api: NetlifyTransport = {
		async request(request) {
			const { status, headers, body } = await replay(
				LIVE_API_PACT,
				sites,
			)(request);
			calls.push(`${request.method} ${new URL(request.url).pathname}`);
			if (request.method === "DELETE" && status === 204) {
				const target = sites.find(({ id }) => request.url.endsWith(id));
				if (target !== undefined) target.deleted = true;
			}
			return { status, headers, body };
		},
	};

	const site: HttpTransport = (request) =>
		replay(
			LIVE_ORIGIN_PACT,
			sites.filter(({ name }) =>
				new URL(request.url).host.startsWith(`${name}.`),
			),
		)(request);

	const options: Omit<
		NetlifyLiveAdapterOptions,
		"productDefinitionDigest" | "unsupported"
	> = {
		owner: {
			consent: async () => {
				calls.push("consent");
				return behaviour.consents ?? true;
			},
			claim: async ({ claimUrl }) => {
				calls.push("claim");
				const name = new URL(claimUrl).pathname.split("/")[2] ?? "";
				const claimed = sites.find((entry) => entry.name === name);
				if (claimed !== undefined) {
					claimed.team = behaviour.claimingTeam ?? OWNER_TEAM;
				}
				endClaim();
				return (
					behaviour.landing?.(name) ??
					`https://app.netlify.com/projects/${name}/overview`
				);
			},
		},
		ownerTokenRef: parseSecretRef("hobo-secret://owner/netlify").ref,
		runner,
		env: {},
		custody: {
			async deposit(value, { purpose, resourceRef }) {
				const ref = `hobo-secret://netlify-live/${resourceRef.replaceAll(":", "-")}/${purpose}`;
				secrets.set(ref, value);
				return ref;
			},
		},
		resolver: {
			async resolve(ref) {
				const value =
					ref === "hobo-secret://owner/netlify"
						? OWNER_TOKEN
						: secrets.get(ref);
				if (value === undefined) throw new Error("unknown secret");
				return new SecretValue(parseSecretRef(ref), value);
			},
		},
		oneTimeActions: createOwnedOneTimeActionStore(
			{
				seal: (value) => Buffer.from(value).toString("base64"),
				open: (value) => Buffer.from(value, "base64").toString("utf8"),
			},
			{ identity: owners },
		),
		actionOwner: owners.issue({
			subject: "owner:fake",
			tenant: "tenant-fake",
			namespace: "project-fake",
			scope: [],
			expiresAt: new Date(START + 24 * HOUR).toISOString(),
		}),
		api,
		site,
		clock: () => nowMs,
		newId: () => {
			ids += 1;
			return `marker-${ids}`;
		},
		sleep: async (ms) => {
			if (ms >= 60_000) await claimEnded;
			nowMs += ms;
		},
	};

	return {
		options,
		calls,
		sites,
		contractViolations: () =>
			worlds.flatMap((world) => world.fidelityViolations()),
		unmatchedCalls: () =>
			worlds.reduce((total, world) => total + world.countUnmatched(), 0),
		secretValues: () => [
			OWNER_TOKEN,
			...secrets.values(),
			...sites.map(({ dropToken }) => dropToken),
		],
	};
}
