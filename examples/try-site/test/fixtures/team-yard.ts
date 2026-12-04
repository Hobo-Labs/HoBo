import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { BindleRequirements } from "@hobo/bindles";
import type {
	AlchemyPrimitiveMapper,
	BindleForAlchemy,
} from "@hobo/iac-alchemy";
import { configureYard } from "@hobo/iac-alchemy/yard";
import { Resource } from "alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import { isString } from "effect/Predicate";
import { checkoutApplication } from "../../checkout/application.js";

type TeamService = Resource<
	"Team.Service",
	{ applicationName: string },
	{ url: string }
>;
export const TeamService = Resource<TeamService>("Team.Service");

type WebHandler = (
	request: Request,
	endpointLabel?: string,
) => Response | Promise<Response>;
type WebEntrypoint = () => WebHandler;

function origin(server: Server): URL {
	const address = server.address();
	if (!address || isString(address)) throw new Error("Expected a TCP listener");
	return new URL(`http://127.0.0.1:${address.port}`);
}

async function serve(handle: WebHandler, observe?: (request: Request) => void) {
	const server = createServer(async (incoming, outgoing) => {
		try {
			const address = origin(server);
			const request = new Request(new URL(incoming.url ?? "/", address), {
				method: incoming.method ?? "GET",
			});
			observe?.(request);
			const response = await handle(request, address.host);
			const body = await response.text();
			outgoing
				.writeHead(response.status, Object.fromEntries(response.headers))
				.end(body);
		} catch {
			outgoing.writeHead(500).end();
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return server;
}

export function teamYard(
	application: BindleForAlchemy<
		WebEntrypoint,
		BindleRequirements
	> = checkoutApplication,
	observeRequest?: (request: Request) => void,
) {
	const entrypoint = application.entrypoint("web");
	if (!entrypoint) throw new Error("The team Yard requires a web entrypoint");
	const servers = new Map<string, Server>();
	const web = {
		resourceTypes: [TeamService.Type],
		operations: [],
		annotations: ["hobo:session-replay"],
		bindsEntrypoint: true,
		validate({ bindleName, declaration, entrypoint: supplied }) {
			if (
				bindleName !== application.name ||
				supplied !== entrypoint ||
				declaration.name !== "web" ||
				declaration.dependsOn.length ||
				declaration.annotations.some(
					({ config }) => !("enabled" in config) || config.enabled !== false,
				)
			)
				throw new Error(
					"This Yard serves the configured web entrypoint with replay disabled",
				);
		},
		build: (input) =>
			Effect.gen(function* () {
				const service = yield* TeamService(input.declaration.name, {
					applicationName: input.bindleName,
				});
				return {
					primary: service,
					resources: [service],
					boundEntrypoint: entrypoint,
					boundDependencies: [],
				};
			}),
	} satisfies AlchemyPrimitiveMapper<
		WebEntrypoint,
		BindleRequirements,
		Provider.Provider<TeamService>
	>;
	return configureYard({
		name: "Team edge",
		properties: { monthlyEstimate: 3 },
		mappings: { web },
		providers: () =>
			Provider.succeed(TeamService, {
				reconcile: ({ instanceId, news }) =>
					Effect.promise(async () => {
						if (news.applicationName !== application.name)
							throw new Error("Unrecognized team service application");
						const server =
							servers.get(instanceId) ??
							(await serve(entrypoint(), observeRequest));
						servers.set(instanceId, server);
						return { url: origin(server).href };
					}),
				delete: ({ instanceId }) =>
					Effect.promise(async () => {
						await servers.get(instanceId)?.[Symbol.asyncDispose]();
						servers.delete(instanceId);
					}),
			}),
	});
}

export const teamCheckout = teamYard(checkoutApplication);
