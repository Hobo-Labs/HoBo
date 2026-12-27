import { AppCatalogError } from "@hobo/example-try-site/app-catalog.ts";
import { loadListings } from "../src/lib/examples/app-listings.js";
import { validateExampleDefinitions } from "../src/lib/examples/catalog.js";

const ids = await validateExampleDefinitions();
console.log(
	`Validated ${ids.length} public example definitions: ${ids.join(", ")}`,
);

try {
	const { community } = await loadListings();
	console.log(
		`Validated ${community.length} community apps: ${community.map(({ id }) => id).join(", ") || "none"}`,
	);
} catch (error) {
	if (!(error instanceof AppCatalogError)) throw error;
	console.error(error.message);
	process.exitCode = 1;
}
