export type Forward = {
	path: string;
	navigate: boolean;
};

export function forwardPath(
	url: URL,
	prefix: string,
	navigate: boolean,
): Forward | undefined {
	if (navigate) {
		if (!url.pathname.startsWith(prefix)) return undefined;
		return {
			path: `/${url.pathname.slice(prefix.length)}${url.search}`,
			navigate,
		};
	}
	const path = url.pathname.startsWith(prefix)
		? `/${url.pathname.slice(prefix.length)}`
		: url.pathname;
	return { path: `${path}${url.search}`, navigate };
}

export function locationInApp(location: string, prefix: string) {
	return location.startsWith("/") && !location.startsWith("//")
		? prefix + location.slice(1)
		: location;
}

export function shim(prefix: string) {
	const quoted = JSON.stringify(prefix);
	return `<script>(()=>{const p=${quoted};const here=location.pathname.startsWith(p)?"/"+location.pathname.slice(p.length):location.pathname;history.replaceState(history.state,"",here+location.search+location.hash);const n=globalThis.navigation;if(!n)return;n.addEventListener("navigate",e=>{if(e.destination.sameDocument||e.hashChange||e.downloadRequest!==null)return;const u=new URL(e.destination.url);if(u.origin!==location.origin||u.pathname.startsWith(p)||!e.cancelable)return;e.preventDefault();location.assign(p+u.pathname.slice(1)+u.search+u.hash)})})()</script>`;
}

export const keepPageStill =
	'(()=>{if(parent===window)return;const scroll=Element.prototype.scrollIntoView;Element.prototype.scrollIntoView=function(options){const{scrollX:left,scrollY:top}=parent;scroll.call(this,options);parent.scrollTo({left,top,behavior:"instant"})}})()';

const phoneStyles =
	"<style>@media (width<=760px){.app-shell .sidebar .bot-foot{flex-direction:row}}</style>";

export function injectShim(html: string, prefix: string) {
	const head = /<head[^>]*>/i.exec(html);
	const script = `${shim(prefix)}<script>${keepPageStill}</script>${phoneStyles}`;
	if (!head) return script + html;
	const end = head.index + head[0].length;
	return html.slice(0, end) + script + html.slice(end);
}
