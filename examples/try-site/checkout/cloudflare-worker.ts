import { bindleCloudflareWorker } from "@hobo/yard-cloudflare/runtime";
import {
	checkoutApplication,
	identifyCheckoutDeployment,
} from "./application.js";

identifyCheckoutDeployment("Cloudflare Workers");
export default bindleCloudflareWorker(checkoutApplication, "web");
