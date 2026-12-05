import { defineStation } from "@hobo/stations/yard";
import { awsCheckout } from "./checkout/aws-yard.js";
import { cloudflareCheckout } from "./checkout/cloudflare-yard.js";

export default defineStation("checkout", {
	yards: [awsCheckout, cloudflareCheckout],
});
