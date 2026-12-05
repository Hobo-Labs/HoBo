import { NETLIFY_DEFAULT_BINDINGS, PROVIDER_TARGET } from "@hobo/cloud-netlify";
import { defineYard } from "@hobo/yards/catalog";

export default defineYard(PROVIDER_TARGET, {
	provider: PROVIDER_TARGET,
	...NETLIFY_DEFAULT_BINDINGS,
});
