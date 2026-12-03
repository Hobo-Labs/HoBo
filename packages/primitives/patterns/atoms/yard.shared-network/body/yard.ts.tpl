import { camp } from "@hobo/core/camps";
import { yard } from "@hobo/core/yards";

export const topology = yard("{{name}}-yard", {
	provider: "{{provider}}",
	network: [
		"{{network}}",
	],
	camps: [
		camp("{{campName}}"),
	],
});
