var e=Object.prototype.toString;function t(t){return e.call(t)===`[object String]`}function n(t){return e.call(t)===`[object Number]`}function r(t){return e.call(t)===`[object Boolean]`}function i(t){return e.call(t)===`[object Object]`}function a(t){return e.call(t)===`[object Array]`}function o(e){return JSON.parse(e)}function s(e){return e instanceof URL?e:new URL(e)}function c(){let e=globalThis.location?.href;return t(e)?e:void 0}var l=/^sha256:[a-f0-9]{64}$/u,u=/^[a-z0-9][a-z0-9._-]*$/u;function d(e){if(!i(e))throw TypeError(`Browser WIT runtime manifest must be an object`);if(e.schemaVersion!==`hobo.browser-wit-runtime/v1`)throw TypeError(`Browser WIT runtime schemaVersion is invalid`);if(e.witWorld!==`hobo:try/browser-station@0.1.0`||!t(e.entryModule)||!e.entryModule.endsWith(`.js`)||!u.test(e.entryModule)||!h(e.componentDigest)||!h(e.sourceDigest)||!h(e.buildDigest))throw TypeError(`Browser WIT runtime provenance is invalid`);let n=f(e.assets,e.entryModule),r=p(e.assetDigests,n),a=m(e.toolchain);return{schemaVersion:`hobo.browser-wit-runtime/v1`,entryModule:e.entryModule,componentDigest:e.componentDigest,sourceDigest:e.sourceDigest,buildDigest:e.buildDigest,witWorld:`hobo:try/browser-station@0.1.0`,toolchain:a,assets:n,assetDigests:r}}function f(e,n){if(!a(e)||e.length===0)throw TypeError(`Browser WIT runtime assets are invalid`);let r=[];for(let n of e){if(!t(n)||!u.test(n))throw TypeError(`Browser WIT runtime assets are invalid`);r.push(n)}if(new Set(r).size!==r.length||!r.includes(n))throw TypeError(`Browser WIT runtime assets are invalid`);return r}function p(e,t){if(!i(e)||Object.keys(e).sort().join(`\0`)!==[...t].sort().join(`\0`))throw TypeError(`Browser WIT runtime assetDigests are invalid`);let n={};for(let r of t){let t=e[r];if(!h(t))throw TypeError(`Browser WIT runtime assetDigests are invalid`);n[r]=t}return n}function m(e){if(!i(e)||!t(e.jco)||!t(e.componentizeJs)||!t(e.esbuild))throw TypeError(`Browser WIT runtime toolchain is invalid`);return{jco:e.jco,componentizeJs:e.componentizeJs,esbuild:e.esbuild}}function h(e){return t(e)&&l.test(e)}async function g(e,t=fetch){let n=new URL(`${e.replace(/\/$/u,``)}/manifest.json`,globalThis.document===void 0?`https://example.invalid/`:document.baseURI);try{return(await t(n,{credentials:`same-origin`})).ok}catch{return!1}}async function _(e){let t=new URL(`${e.assetBaseUrl.replace(/\/$/u,``)}/manifest.json`,document.baseURI),n=await fetch(t,{credentials:`same-origin`});if(!n.ok)throw Error(`Browser WIT runtime manifest unavailable (${n.status})`);let r=d(await n.json()),i=await S(r.entryModule,r,t),a=r.assets.filter(e=>e.endsWith(`.wasm`)),o=await Promise.all(a.map(async e=>({name:e,base64:x(await S(e,r,t))}))),s=v({...e,entryModuleSource:new TextDecoder().decode(i),wasmAssets:o,manifest:r}),c=URL.createObjectURL(new Blob([s],{type:`text/html`}));return{url:c,evidence:{componentModel:!0,componentDigest:r.componentDigest,witWorld:r.witWorld,toolchain:r.toolchain},revoke:()=>URL.revokeObjectURL(c)}}function v(e){let t=y({exampleId:e.exampleId,title:e.title,ui:e.ui,stationId:e.stationId,targetLabel:e.targetLabel,runtime:e.runtime,restored:e.restored??[],componentDigest:e.manifest.componentDigest,entryModuleSource:e.entryModuleSource,wasmAssets:e.wasmAssets});return`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>${b(e.title)} · ${b(e.targetLabel)}</title>
  <style>
    :root { color-scheme: light dark; font: 1rem/1.5 system-ui, sans-serif; }
    * { box-sizing: border-box }
    body { margin: 0; color: CanvasText; background: Canvas }
    main { margin: auto; max-width: 38rem; padding: 1rem }
    h1 { margin: 0 0 .8rem; font-size: 1.15rem }
    .controls, .row { display: flex; gap: .5rem; flex-wrap: wrap }
    input, button { font: inherit; color: inherit; border: 2px solid; border-radius: .5rem; padding: .55rem .85rem; min-height: 44px }
    input { min-width: 7rem; flex: 1 1 45%; background: Canvas }
    button { font-weight: 700; background: CanvasText; color: Canvas; cursor: pointer }
    button.secondary { color: CanvasText; background: Canvas }
    button:disabled { opacity: .6; cursor: wait }
    #result { display: block; margin-top: .9rem; overflow-wrap: anywhere; white-space: pre-wrap }
    #result label { display: flex; gap: .6rem; align-items: center; min-height: 44px; cursor: pointer }
    #result input { flex: none; min-width: 0; min-height: 0; width: 1.25rem; height: 1.25rem; accent-color: CanvasText }
    input:checked + span { text-decoration: line-through }
    #result.greeting { font-weight: 700; font-size: 1.4rem }
    details { margin-top: 1rem; overflow-wrap: anywhere; font-size: .85rem }
    summary { cursor: pointer; padding: .5rem 0 }
    pre { white-space: pre-wrap }
    .hidden { display: none }
  </style>
</head>
<body>
  <main>
    <h1 id="title"></h1>
    <div class="controls" id="controls"></div>
    <div id="result" role="status">Starting the app…</div>
    <details>
      <summary>Technical details</summary>
      <div>${b(e.targetLabel)} · <span id="status">Starting…</span></div>
      <div id="station"></div>
      <div id="proof"></div>
      <pre id="response"></pre>
    </details>
  </main>
  <script type="module">
    const config = ${t};
    const status = document.querySelector("#status");
    const controls = document.querySelector("#controls");
    const result = document.querySelector("#result");
    document.querySelector("#title").textContent = config.ui === "todos" ? "My to-do list" : config.title;
    document.querySelector("#station").textContent = config.stationId;
    document.querySelector("#proof").textContent = "verified WIT runtime · component provenance " + config.componentDigest;

    function route(action) {
      return config.runtime.routes.find((candidate) => candidate.action === action);
    }
    function button(label, action, body) {
      const element = document.createElement("button");
      element.textContent = label;
      element.addEventListener("click", () => call(action, body ? body() : undefined));
      controls.append(element);
      return element;
    }
    function input(placeholder) {
      const element = document.createElement("input");
      element.placeholder = placeholder;
      element.setAttribute("aria-label", placeholder);
      element.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.isComposing) controls.querySelector("button")?.click();
      });
      controls.append(element);
      return element;
    }
    function show(response) {
      const raw = JSON.stringify(response.body, null, 2);
      document.querySelector("#response").textContent = raw;
      if (response.status >= 400) {
        result.textContent = "That didn’t work. Try again.";
      } else if (config.ui === "hello") {
        result.className = "greeting";
        result.textContent = response.body.greeting;
      } else if (config.ui === "todos") {
        if (!response.body.items) return;
        result.replaceChildren();
        if (!response.body.items.length) result.textContent = "Add your first task above.";
        for (const item of response.body.items) {
          const row = document.createElement("label");
          const box = document.createElement("input");
          box.type = "checkbox";
          box.checked = item.completed;
          box.addEventListener("change", async () => {
            const updated = await call("toggle", { id: item.id });
            if (updated?.status === 200) {box.checked = updated.body.completed;await persist();}
          });
          const text = document.createElement("span");
          text.textContent = item.text;
          row.append(box, text);
          result.append(row);
        }
      } else {
        result.textContent = raw;
      }
    }
    async function persist(){
     const list=await call("list",undefined,true);
     if(config.restored)parent.postMessage({source:"hobo-tasks",stationId:config.stationId,tasks:list.body.items},"*");
    }
    let component;
    function allButtons() {
      return document.querySelectorAll("button");
    }
    async function call(action, body, required = false) {
      const match = route(action);
      if (!match) {
        if (required) throw new Error("Missing app action");
        return null;
      }
      allButtons().forEach((item) => { item.disabled = true; });
      try {
        const response = component.invoke({
          exampleId: config.exampleId,
          stationId: config.stationId,
          method: match.method,
          path: match.path,
		  bodyJson: JSON.stringify(body ?? {}),
		});
        const parsed = { status: response.status, body: JSON.parse(response.bodyJson) };
        if (required && parsed.status >= 400) throw new Error("The app could not start");
        show(parsed);
        return parsed;
      } catch (error) {
        show({ status: 500, body: { error: error instanceof Error ? error.message : String(error) } });
		if (required) throw error;
        return null;
      } finally {
        allButtons().forEach((item) => { item.disabled = false; });
      }
    }
    async function mountSaasUi() {
      controls.classList.add("hidden");
      const panels = document.createElement("div");
      panels.className = "panels";
      const auth = document.createElement("section");
      auth.className = "panel";
      auth.innerHTML = "<h2>Auth</h2><div class=\\"row\\"></div><div class=\\"row\\"></div>";
      const store = document.createElement("section");
      store.className = "panel";
      store.innerHTML = "<h2>Store</h2><div class=\\"row\\"></div>";
      const admin = document.createElement("section");
      admin.className = "panel hidden";
      admin.innerHTML = "<h2>Admin</h2><div class=\\"row\\"></div>";
      panels.append(auth, store, admin);
      controls.after(panels);
      const authRows = auth.querySelectorAll(".row");
      const email = document.createElement("input");
      email.placeholder = "email";
      email.value = "admin@demo.hobo";
      const password = document.createElement("input");
      password.placeholder = "password";
      password.type = "password";
      password.value = "demo";
      const name = document.createElement("input");
      name.placeholder = "display name";
      authRows[0].append(email, password, name);
      function makeButton(label, action, body, secondary) {
        const element = document.createElement("button");
        element.textContent = label;
        if (secondary) element.classList.add("secondary");
        element.addEventListener("click", async () => {
          const response = await call(action, body());
          if (response) await refreshSaas(response);
        });
        return element;
      }
      authRows[1].append(
        makeButton("Sign up", "signup", () => ({ email: email.value, password: password.value, name: name.value })),
        makeButton("Log in", "login", () => ({ email: email.value, password: password.value })),
        makeButton("Log out", "logout", () => ({}), true),
        makeButton("Me", "me", () => ({}), true),
      );
      const storeRow = store.querySelector(".row");
      storeRow.append(
        makeButton("List products", "listProducts", () => ({})),
        makeButton("Checkout first", "checkout", () => ({ productId: "1" })),
        makeButton("My orders", "listOrders", () => ({}), true),
      );
      admin.querySelector(".row").append(
        makeButton("List users", "adminListUsers", () => ({})),
      );
      async function refreshSaas(last) {
        const me = last?.body?.session ? last : await call("me", {});
        const session = me?.body?.session;
        admin.classList.toggle("hidden", !(session && session.role === "admin"));
        await call("listProducts", {});
      }
      await call("login", { email: "admin@demo.hobo", password: "demo" });
      await refreshSaas(null);
    }

	    try {
	      const objectUrls = [];
	      let moduleSource = config.entryModuleSource;
	      for (const asset of config.wasmAssets) {
	        const binary = atob(asset.base64);
	        const bytes = new Uint8Array(binary.length);
	        for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	        const assetUrl = URL.createObjectURL(new Blob([bytes], { type: "application/wasm" }));
	        objectUrls.push(assetUrl);
	        moduleSource = moduleSource.replaceAll("./" + asset.name, assetUrl);
	        moduleSource = moduleSource.replaceAll(asset.name, assetUrl);
	      }
	      const moduleUrl = URL.createObjectURL(new Blob([moduleSource], { type: "text/javascript" }));
	      objectUrls.push(moduleUrl);
	      addEventListener("unload", () => objectUrls.forEach((url) => URL.revokeObjectURL(url)), { once: true });
	      component = await import(moduleUrl);
	      await component.$init;
      if (typeof component.invoke !== "function") throw new Error("WIT invoke export missing");
      if (config.ui === "counter") {
        button("Increment", "increment", () => ({ by: 1 }));
        const reset = button("Reset", "reset"); reset.classList.add("secondary");
		await call("read", undefined, true);
      } else if (config.ui === "hello") {
        const name = input("Optional name");
        button("Greet", "greet", () => ({ name: name.value }));
        await call("greet", {}, true);
      } else if (config.ui === "todos") {
        for(const task of config.restored)await call("create",task,true);
        const text = input("New task");
        text.maxLength=160;
        const saved=document.createElement("small");
        controls.after(saved);
        addEventListener("message",e=>{
         if(e.source!==parent||e.data?.stationId!==config.stationId)return;
         if(e.data.status==="saved")saved.textContent=e.data.detail;
        });
        const add = document.createElement("button");
        add.textContent = "Add task";
        add.addEventListener("click", async () => {
          if (!text.value.trim()) return text.focus();
          const added = await call("create", { text: text.value.trim(), completed: false });
          if (added?.status === 201) {
            text.value = "";
            await persist();
            text.focus();
          }
        });
        controls.append(add);
        await call("list", undefined, true);
      } else if (config.ui === "notes") {
        const text = input("New note");
        button("Add", "create", () => ({ text: text.value, completed: false }));
        button("Delete first", "delete", () => ({ id: "1" }));
        await call("list", undefined, true);
      } else if (config.ui === "saas") {
        await mountSaasUi();
      } else {
        const message = input("Queue message");
        button("Enqueue", "enqueue", () => ({ message: message.value }));
        const drain = button("Drain", "drain"); drain.classList.add("secondary");
		await call(route("list") ? "list" : "read", undefined, true);
      }
      status.textContent = "component ready";
      parent.postMessage({ source: "hobo-browser-station", stationId: config.stationId, status: "ready" }, "*");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      status.textContent = "component failed";
      show({ status: 500, body: { error: message } });
      parent.postMessage({ source: "hobo-browser-station", stationId: config.stationId, status: "error", message }, "*");
    }
  <\/script>
</body>
</html>`}function y(e){return JSON.stringify(e).replaceAll(`<`,`\\u003c`)}function b(e){return e.replaceAll(`&`,`&amp;`).replaceAll(`<`,`&lt;`).replaceAll(`>`,`&gt;`).replaceAll(`"`,`&quot;`)}function x(e){let t=[];for(let n=0;n<e.length;n+=32768)t.push(String.fromCharCode(...e.subarray(n,n+32768)));return btoa(t.join(``))}async function S(e,t,n){let r=await fetch(new URL(e,n),{credentials:`same-origin`});if(!r.ok)throw Error(`Browser WIT asset ${e} unavailable (${r.status})`);let i=new Uint8Array(await r.arrayBuffer());if(`sha256:${C(new Uint8Array(await crypto.subtle.digest(`SHA-256`,i)))}`!==t.assetDigests[e])throw Error(`Browser WIT asset digest mismatch: ${e}`);return i}function C(e){return[...e].map(e=>e.toString(16).padStart(2,`0`)).join(``)}function w(e,t,n){return new Promise((r,i)=>{let a=window.setTimeout(()=>s(Error(`station bootstrap timed out: ${t}`)),2e4),o=n=>{n.source===e.contentWindow&&n.data?.source===`hobo-browser-station`&&n.data?.stationId===t&&s(n.data.status===`ready`?void 0:Error(n.data.message??`station failed: ${t}`))};function s(e){window.clearTimeout(a),window.removeEventListener(`message`,o),e?i(e):r()}window.addEventListener(`message`,o),e.src=n})}var T=[`GET`,`POST`,`PATCH`,`DELETE`],E=[`health`,`read`,`increment`,`reset`,`list`,`create`,`delete`,`toggle`,`enqueue`,`drain`,`greet`,`signup`,`login`,`logout`,`me`,`listProducts`,`checkout`,`listOrders`,`adminListUsers`];function D(e){if(!a(e))throw TypeError(`Examples catalog must be an array`);return e.map((e,t)=>O(e,`catalog[${t}]`))}function O(e,t){let n=P(e,t),r=V(n.ui,`${t}.ui`,[`counter`,`hello`,`notes`,`todos`,`queue`,`saas`]),i=A(n.topology,`${t}.topology`),a=new Set(i.yards.map(({id:e})=>e));if(i.homeStation.registeredYardIds.some(e=>!a.has(e))||i.junction.yardIds.some(e=>!a.has(e))||i.allowedYardIds?.some(e=>!i.junction.yardIds.includes(e)))throw TypeError(`${t}.topology references an unknown Yard`);let o=n.deployKind===void 0?`browser-wit`:V(n.deployKind,`${t}.deployKind`,[`browser-wit`,`local-bridge`]);return{id:F(n.id,`${t}.id`),title:F(n.title,`${t}.title`),blurb:F(n.blurb,`${t}.blurb`),tags:L(n.tags,`${t}.tags`),needs:L(n.needs,`${t}.needs`),ui:r,deployKind:o,entry:F(n.entry,`${t}.entry`),sourcePath:F(n.sourcePath,`${t}.sourcePath`),source:F(n.source,`${t}.source`),handlersSource:n.handlersSource===void 0?``:I(n.handlersSource,`${t}.handlersSource`),bindleContainers:k(n.bindleContainers,`${t}.bindleContainers`),bindleWebApp:ee(n.bindleWebApp,`${t}.bindleWebApp`),appPolicy:M(n.appPolicy,`${t}.appPolicy`),deploymentPolicy:M(n.deploymentPolicy,`${t}.deploymentPolicy`),topology:i,runtime:j(n.runtime,`${t}.runtime`)}}function ee(e,t){if(e==null)return null;let n=P(e,t);return{framework:F(n.framework,`${t}.framework`),root:F(n.root,`${t}.root`)}}function k(e,t){if(e===void 0)return[];if(!a(e))throw TypeError(`${t} must be an array`);return e.map((e,n)=>{let r=P(e,`${t}[${n}]`);return{name:F(r.name,`${t}[${n}].name`),image:F(r.image,`${t}[${n}].image`)}})}function A(e,t){let n=P(e,t),r=P(n.homeStation,`${t}.homeStation`),i=P(n.junction,`${t}.junction`);if(!a(n.yards)||n.yards.length===0)throw TypeError(`${t}.yards must be a non-empty array`);let o=n.yards.map((e,n)=>{let r=P(e,`${t}.yards[${n}]`),i={id:F(r.id,`${t}.yards[${n}].id`),targetId:F(r.targetId,`${t}.yards[${n}].targetId`),providerId:F(r.providerId,`${t}.yards[${n}].providerId`),campId:F(r.campId,`${t}.yards[${n}].campId`)};return r.moduleSpecifier===void 0?i:{...i,moduleSpecifier:F(r.moduleSpecifier,`${t}.yards[${n}].moduleSpecifier`)}});if(new Set(o.map(({id:e})=>e)).size!==o.length)throw TypeError(`${t}.yards must have unique ids`);return{homeStation:{id:F(r.id,`${t}.homeStation.id`),registeredYardIds:L(r.registeredYardIds,`${t}.homeStation.registeredYardIds`)},yards:o,junction:{id:F(i.id,`${t}.junction.id`),yardIds:L(i.yardIds,`${t}.junction.yardIds`)},allowedYardIds:n.allowedYardIds===null?null:L(n.allowedYardIds,`${t}.allowedYardIds`)}}function j(e,t){let n=P(e,t);if(n.schemaVersion!==`hobo.try-runtime/v1`)throw TypeError(`${t}.schemaVersion is invalid`);let r=P(n.resources,`${t}.resources`),i={};for(let[e,n]of Object.entries(r)){let r=P(n,`${t}.resources.${e}`);i[e]={kind:V(r.kind,`${t}.resources.${e}.kind`,[`kv`,`queue`]),initial:r.initial??null}}if(!a(n.routes)||n.routes.length===0)throw TypeError(`${t}.routes must be a non-empty array`);return{schemaVersion:`hobo.try-runtime/v1`,resources:i,routes:n.routes.map((e,n)=>{let r=P(e,`${t}.routes[${n}]`),a=r.resource===void 0?void 0:F(r.resource,`${t}.routes[${n}].resource`);if(a!==void 0&&!(a in i))throw TypeError(`${t}.routes[${n}] references an unknown resource`);let o={method:V(r.method,`${t}.routes[${n}].method`,T),path:F(r.path,`${t}.routes[${n}].path`),action:V(r.action,`${t}.routes[${n}].action`,E)};return a!==void 0&&(o.resource=a),r.key!==void 0&&(o.key=F(r.key,`${t}.routes[${n}].key`)),o})}}function M(e,t){let n=P(e,t),r={};return n.preferLocal!==void 0&&(r.preferLocal=R(n.preferLocal,`${t}.preferLocal`)),n.routing!==void 0&&(r.routing=V(n.routing,`${t}.routing`,[`local-first`,`latency-first`,`cost-first`])),n.redundancy!==void 0&&(r.redundancy=V(n.redundancy,`${t}.redundancy`,[`none`,`active-passive`,`active-active`,`mirror`])),n.maxReplicas!==void 0&&(r.maxReplicas=B(n.maxReplicas,`${t}.maxReplicas`,0)),n.maxConcurrent!==void 0&&(r.maxConcurrent=B(n.maxConcurrent,`${t}.maxConcurrent`,1)),n.monthlySpendCapUsd!==void 0&&(r.monthlySpendCapUsd=z(n.monthlySpendCapUsd,`${t}.monthlySpendCapUsd`)),n.resourcePool!==void 0&&(r.resourcePool=L(n.resourcePool,`${t}.resourcePool`).map(e=>V(e,`${t}.resourcePool`,[`local`,`anonymous-remote`,`paid-remote`]))),r}function N(e,t){if(e===void 0)throw TypeError(`${t} is required`);return e}function P(e,t){let n=N(e,t);if(!i(n))throw TypeError(`${t} must be an object`);return n}function F(e,n){let r=N(e,n);if(!t(r)||r.length===0)throw TypeError(`${n} must be a non-empty string`);return r}function I(e,n){let r=N(e,n);if(!t(r))throw TypeError(`${n} must be a string`);return r}function L(e,n){let r=N(e,n);if(!a(r))throw TypeError(`${n} must be a string array`);let i=[];for(let e of r){if(!t(e))throw TypeError(`${n} must be a string array`);i.push(e)}return[...new Set(i)]}function R(e,t){let n=N(e,t);if(!r(n))throw TypeError(`${t} must be boolean`);return n}function z(e,t){let r=N(e,t);if(!n(r)||!Number.isFinite(r)||r<0)throw TypeError(`${t} must be a non-negative number`);return r}function B(e,t,n){let r=z(e,t);if(!Number.isInteger(r)||r<n)throw TypeError(`${t} must be an integer >= ${n}`);return r}function V(e,n,r){let i=N(e,n);if(!t(i))throw TypeError(`${n} is invalid`);for(let e of r)if(e===i)return e;throw TypeError(`${n} is invalid`)}var H=Object.freeze({preferLocal:!0,routing:`local-first`,redundancy:`none`,maxReplicas:1,maxConcurrent:4,monthlySpendCapUsd:0,resourcePool:Object.freeze([`local`,`anonymous-remote`])});function U(e={},t={}){let n={...H,...e,...t};return{...n,maxReplicas:t.maxReplicas??e.maxReplicas??Y(n.redundancy)}}function W(e,t,n=null){te(e,t);let r=n?new Set(n):null,i=r?e.filter(e=>!r.has(e.yardId)).map(e=>({target:e,reason:`yard-blocked`,detail:`target is not in this deployment's Yard allow-list`})):[],a=new Set(t.resourcePool),o=[],s=[];for(let t of e)(!r||r.has(t.yardId))&&(a.has(t.resourceClass)?t.canHostNow?o.push(t):s.push({target:t,reason:`cannot-host`,detail:t.unavailableReason??`target cannot host this app now`}):s.push({target:t,reason:`not-in-resource-pool`,detail:`${t.resourceClass} is not in resourcePool`}));let c=G(o,t),l=[],u=0;for(let e of c){let n=u+e.estimatedMonthlySpendUsd;e.resourceClass===`paid-remote`&&n>t.monthlySpendCapUsd?s.push({target:e,reason:`spend-cap`,detail:`cumulative estimate $${n}/month exceeds $${t.monthlySpendCapUsd} cap`}):(u=n,l.push(e))}let d=J(t),f=l.slice(0,d).map((e,n)=>({target:e,role:q(t.redundancy,n)})),p=[...i,...s,...l.slice(d).map(e=>({target:e,reason:`over-replica-budget`,detail:`over replica budget (redundancy=${t.redundancy}, maxReplicas=${d})`}))].sort((e,t)=>Q(e.target.id,t.target.id)),m=f.length>1?{yardIds:f.map(({target:e})=>e.yardId),routing:X(f,t.routing)}:null;return{policy:t,provision:f,skipped:p,replicas:f.length,summary:`redundancy=${t.redundancy} → ${Z(f)}`,junction:m}}function G(e,t){let n=[...e].sort((e,n)=>K(e,t.preferLocal)-K(n,t.preferLocal)||Q(e.id,n.id));if(t.redundancy!==`active-passive`||!t.preferLocal)return n;let r=n.find(e=>e.resourceClass===`local`);return r?[r,...n.filter(e=>e!==r&&e.resourceClass!==`local`),...n.filter(e=>e!==r&&e.resourceClass===`local`)]:n}function K(e,t){return e.id===`browser-wasm`&&t?0:e.id===`webernetes`&&t?1:e.resourceClass===`local`?t?2:3:t?3:0}function q(e,t){return t===0?`primary`:e===`active-passive`?`standby`:`replica`}function J(e){return e.redundancy===`none`?Math.min(e.maxReplicas,1):e.redundancy===`active-passive`?Math.min(e.maxReplicas,2):e.maxReplicas}function Y(e){return e===`none`?1:e===`mirror`?3:2}function X(e,t){let[n,...r]=e;return n?r.length===0?`${t} · single-host · ${n.target.id}`:`${t} · ${e.map(({target:e,role:t})=>`${t}=${e.id}`).join(` · `)}`:`${t} · no live yards`}function Z(e){let[t,...n]=e;if(!t)return`provision 0 hosts`;if(n.length===0){let{target:e,role:n}=t;return`provision 1 ${n} host → ${e.id}`}return`provision ${e.length} hosts → ${e.map(({target:e,role:t})=>`${e.id} ${t}`).join(` + `)}`}function Q(e,t){return e<t?-1:+(e>t)}function te(e,t){if(!Number.isInteger(t.maxReplicas)||t.maxReplicas<0)throw RangeError(`maxReplicas must be a non-negative integer`);if(!Number.isInteger(t.maxConcurrent)||t.maxConcurrent<1)throw RangeError(`maxConcurrent must be a positive integer`);if(!Number.isFinite(t.monthlySpendCapUsd)||t.monthlySpendCapUsd<0)throw RangeError(`monthlySpendCapUsd must be finite and non-negative`);let n=new Set,r=new Set;for(let t of e){if(n.has(t.id))throw TypeError(`duplicate target id: ${t.id}`);if(r.has(t.yardId))throw TypeError(`duplicate Yard id: ${t.yardId}`);if(!Number.isFinite(t.estimatedMonthlySpendUsd)||t.estimatedMonthlySpendUsd<0)throw RangeError(`target ${t.id} estimatedMonthlySpendUsd must be finite and non-negative`);n.add(t.id),r.add(t.yardId)}}var ne=Object.freeze([`http`,`compute`,`kv`,`queue`,`container`,`objectStore`,`database`]);function re(e){switch(e){case`kv`:case`queue`:return`memory`;case`container`:return`not native — prefer capsule/worker compute`;case`database`:return`not native — select provider with database port`;case`objectStore`:return`not native — select provider with objectStore port`;default:return}}function ie(e){let t=new Set(e);t.has(`compute`)&&t.add(`http`);let n={};for(let e of ne){if(t.has(e))continue;let r=re(e);r&&(n[e]=r)}return Object.freeze(n)}function $(e){let t=e.canHostNow??e.supportsAnonymousTemporaryDeploy;return{label:e.label,resourceClass:e.resourceClass,canHostNow:t,...e.unavailableReason?{unavailableReason:e.unavailableReason}:t?{}:{unavailableReason:`No password-free temporary/agent provision API — fail closed (no permanent tokens)`},native:Object.freeze([...e.native]),preferDegrades:ie(e.native),environment:e.environment,supportsAnonymousTemporaryDeploy:e.supportsAnonymousTemporaryDeploy}}var ae={"browser-wasm":$({label:`Browser WASM`,resourceClass:`local`,native:[`http`,`compute`,`kv`,`queue`],environment:`browser Component Model guest host (temporary local station)`,supportsAnonymousTemporaryDeploy:!0}),webernetes:$({label:`Webernetes (local)`,resourceClass:`local`,native:[`http`,`compute`,`kv`,`queue`,`container`],environment:`local Docker bridge temporary Environment Station`,supportsAnonymousTemporaryDeploy:!0}),cloudflare:$({label:`Cloudflare`,resourceClass:`anonymous-remote`,native:[`http`,`compute`,`kv`,`objectStore`],environment:`Temporary Accounts Workers (no permanent token)`,supportsAnonymousTemporaryDeploy:!0}),netlify:$({label:`Netlify`,resourceClass:`anonymous-remote`,native:[`http`,`compute`],environment:`Netlify anonymous deploy (netlify deploy --allow-anonymous / Drop); claim within ~1h — never NETLIFY_AUTH_TOKEN`,supportsAnonymousTemporaryDeploy:!0}),lakebed:$({label:`Lakebed (local)`,resourceClass:`local`,native:[`http`,`compute`,`kv`,`objectStore`,`database`],environment:`Lakebed anonymous deploy (zero account) → claim later; no LAKEBED_TOKEN`,supportsAnonymousTemporaryDeploy:!0})};export{g as a,s as c,r as d,n as f,o as h,D as i,c as l,t as m,U as n,_ as o,i as p,W as r,w as s,ae as t,a as u};