import { env } from "@hobo/core/bindles";

export const campEnv = env({
	GREETING_PREFIX: "{{greetingPrefix}}",
	APP_TITLE: "{{appTitle}}",
});
