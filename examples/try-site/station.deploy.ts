import { defineStation } from "@hobo/stations/yard";
import cloudflare from "./yards/cloudflare.deploy.js";

export default defineStation("examples", {
	yards: [cloudflare],
});
