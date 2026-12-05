import { bindleCloudflareWorker } from "@hobo/iac-alchemy/cloudflare/runtime";
import {
	checkoutApplication,
	identifyCheckoutDeployment,
} from "./application.js";

identifyCheckoutDeployment("Cloudflare Workers");
export default bindleCloudflareWorker(checkoutApplication, "web");
