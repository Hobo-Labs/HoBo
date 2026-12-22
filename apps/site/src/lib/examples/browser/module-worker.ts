export function moduleWorker(url: string) {
	if (new URL(url, self.location.href).origin === self.location.origin)
		return new Worker(url, { type: "module" });
	const source = URL.createObjectURL(
		new Blob([`import ${JSON.stringify(url)};`], { type: "text/javascript" }),
	);
	return new Worker(source, { type: "module" });
}
