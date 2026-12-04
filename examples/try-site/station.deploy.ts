import { station } from "./station.js";
import { browserWasm } from "@hobo/cloud-browser-wasm";
import { cloudflare } from "@hobo/cloud-cloudflare";
import { lakebed } from "@hobo/cloud-lakebed";
import { webernetes } from "@hobo/cloud-webernetes";

export default station({
	yards: [browserWasm, webernetes, lakebed, cloudflare],
});
