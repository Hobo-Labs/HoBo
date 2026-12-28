import { bindle } from "@hobo/bindles";

export default bindle("hobo-ai", (b) => {
	const credentials = b.secret().allow("access");
	const usage = b.data();
	return { credentials, usage, gateway: b.api().dependsOn(credentials, usage) };
});
