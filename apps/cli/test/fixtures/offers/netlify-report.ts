import { recipeTemplates } from "@hobo/cloud-defaults/deployment-recipes";
import {
	type AnonymousSiteDriverOptions,
	createNetlifyAnonymousSiteDriver,
	type DeployInput,
	NETLIFY_ANONYMOUS_STATIC_SITE_DEFINITION_ID,
	NETLIFY_PROVIDER_ID,
} from "@hobo/cloud-netlify";
import { configureYard } from "@hobo/iac-alchemy/yard";
import { composeYard } from "@hobo/yards/catalog";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

class ReportRuntime extends Context.Service<
	ReportRuntime,
	{
		readonly driver: AnonymousSiteDriverOptions;
		deployment(name: string): DeployInput;
		remove(siteId: string): Promise<void>;
	}
>()("Test/ReportRuntime") {}

type ReportSite = Resource<
	"Test.NetlifyReport",
	Record<string, never>,
	{ readonly siteId: string; readonly siteUrl: string }
>;
const ReportSite = Resource<ReportSite>("Test.NetlifyReport");

const configureSite = (provider: string) =>
	configureYard(
		composeYard("reports", {
			provider,
			regions: [],
			bindings: [],
		}),
		{
			mappings: {
				web: {
					productDefinitionId: NETLIFY_ANONYMOUS_STATIC_SITE_DEFINITION_ID,
					build({
						declaration,
					}: {
						readonly declaration: { readonly name: string };
					}) {
						return Effect.map(ReportSite(declaration.name, {}), (primary) => ({
							primary,
							resources: [primary],
							boundDependencies: [],
						}));
					},
				},
			},
			providers: () =>
				Layer.unwrap(
					Effect.map(ReportRuntime, (runtime) => {
						const driver = createNetlifyAnonymousSiteDriver(runtime.driver);
						return Provider.succeed(ReportSite, {
							reconcile: ({ id, output }) =>
								output
									? Effect.succeed(output)
									: Effect.promise(async () => {
											const { siteId, siteUrl } = await driver.deploy(
												runtime.deployment(id),
											);
											return { siteId, siteUrl };
										}),
							delete: ({ output }) =>
								Effect.promise(() => runtime.remove(output.siteId)),
						});
					}),
				),
		},
	);

const site = configureSite(NETLIFY_PROVIDER_ID);
export const otherSite = configureSite("cloudflare");

export default [recipeTemplates.netlifyGeneratedReport(site)];
