import {
	type PactDocument,
	parsePactDocument,
} from "@hobo/testing-contract-harness";

const OWNER = { authorization: "Bearer FAKE-owner-token" };
const HTML = { "content-type": "text/html; charset=UTF-8" };
const REFUSED = { code: 401, message: "Access Denied" };
const ABSENT = { code: 404, message: "Not Found" };
const SITES = [1, 2];

export function stateOfInteraction(description: string): string {
	return description.split(": ", 1)[0] ?? "";
}

export const LIVE_API_PACT = pact(
	"NetlifyApi",
	"Hand-authored. Reading and deleting a site, listing accounts and uploading a deploy file follow Netlify's API reference (https://open-api.netlify.com/). The anonymous reads and the drop token as a bearer follow the source of netlify-cli 27.1.1. Netlify does not document what a drop token gets after a claim, which status an unclaimed site returns to another account, or what a second upload to a finished deploy returns; a live run has to settle those. Ids and tokens are synthetic. No provider has verified this pact.",
	[
		{
			description: "always: the owner's token lists its teams",
			request: { method: "GET", path: "/api/v1/accounts", headers: OWNER },
			response: {
				status: 200,
				body: [{ id: "FAKE-team-owner", slug: "owner" }],
			},
		},
		...SITES.flatMap((n) => {
			const site = `/api/v1/sites/FAKE-site-${n}`;
			const record = `${site}/deploys/FAKE-deploy-${n}`;
			const file = `/api/v1/deploys/FAKE-deploy-${n}/files/index.html`;
			return [
				{
					description: `drop token ${n} works: it uploads a file to its deploy`,
					request: {
						method: "PUT",
						path: file,
						headers: { authorization: `Bearer FAKE-drop-token-${n}` },
					},
					response: {
						status: 200,
						body: { id: "/index.html", path: "/index.html" },
					},
				},
				{
					description: `site ${n} exists: any other token is refused an upload`,
					request: { method: "PUT", path: file },
					response: { status: 401, body: REFUSED },
				},
				{
					description: `site ${n} exists: anyone reads its public deploy record`,
					request: { method: "GET", path: record },
					response: {
						status: 200,
						body: { id: `FAKE-deploy-${n}`, state: "ready" },
					},
				},
				{
					description: `site ${n} belongs to the owner: the owner's token reads it`,
					request: { method: "GET", path: site, headers: OWNER },
					response: {
						status: 200,
						body: {
							id: `FAKE-site-${n}`,
							name: `fake-name-${n}`,
							account_id: "FAKE-team-owner",
							ssl_url: `https://fake-name-${n}.netlify.app`,
						},
					},
				},
				{
					description: `site ${n} does not belong to the owner: the owner's token is refused`,
					request: { method: "GET", path: site, headers: OWNER },
					response: { status: 401, body: REFUSED },
				},
				{
					description: `site ${n} can be deleted: the owner's token deletes it`,
					request: { method: "DELETE", path: site, headers: OWNER },
					response: { status: 204 },
				},
				{
					description: `site ${n} cannot be deleted: Netlify fails`,
					request: { method: "DELETE", path: site, headers: OWNER },
					response: {
						status: 500,
						body: { code: 500, message: "Internal Server Error" },
					},
				},
				{
					description: `site ${n} is gone: the site is absent`,
					request: { method: "GET", path: site },
					response: { status: 404, body: ABSENT },
				},
				{
					description: `site ${n} is gone: its deploy record is absent`,
					request: { method: "GET", path: record },
					response: { status: 404, body: ABSENT },
				},
				{
					description: `site ${n} is gone: an upload finds nothing`,
					request: { method: "PUT", path: file },
					response: { status: 404, body: ABSENT },
				},
			];
		}),
	],
);

export const LIVE_ORIGIN_PACT = pact(
	"NetlifyDeploymentOrigin",
	"Hand-authored. The password form and cookie follow provider-netlify-drop-password-gate.pact.json. That a claimed site opens without the anonymous password is an assumption from Netlify's page on anonymous deploys, which says a claimed project takes the team's default visibility; a live run has to settle it. Markers, password and cookie are synthetic. No provider has verified this pact.",
	SITES.flatMap((n) => {
		const page = { status: 200, headers: HTML, body: `marker-${n}` };
		return [
			{
				description: `site ${n} asks for a password: the session cookie opens it`,
				request: {
					method: "GET",
					path: "/",
					headers: { cookie: "nf-session=session-0001" },
				},
				response: page,
			},
			{
				description: `site ${n} asks for a password: a visitor gets the form`,
				request: { method: "GET", path: "/" },
				response: {
					status: 401,
					headers: HTML,
					body: '<form method="post" action="/"><input type="hidden" name="form-name" value="form 1"><input type="password" name="password"></form>',
				},
			},
			{
				description: `site ${n} asks for a password: the form sets the cookie`,
				request: {
					method: "POST",
					path: "/",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: "form-name=form+1&password=FAKE-visitor-password",
				},
				response: {
					status: 302,
					headers: {
						location: "/",
						"set-cookie": "nf-session=session-0001; Path=/; Secure; HttpOnly",
					},
				},
			},
			{
				description: `site ${n} is open: any visitor gets the page`,
				request: { method: "GET", path: "/" },
				response: page,
			},
			{
				description: `site ${n} is gone: a visitor gets not found`,
				request: { method: "GET", path: "/" },
				response: { status: 404, headers: HTML, body: "Not Found" },
			},
		];
	}),
);

function pact<TInteractions>(
	provider: string,
	note: string,
	interactions: TInteractions,
): PactDocument {
	return parsePactDocument(
		{
			consumer: { name: "HoboCloudNetlifyLiveAdapter" },
			provider: { name: provider },
			interactions,
			metadata: { pactSpecification: { version: "3.0.0" }, note },
		},
		provider,
	);
}
