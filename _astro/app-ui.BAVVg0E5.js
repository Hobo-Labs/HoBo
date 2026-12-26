import{a as e,i as t,n,o as r,r as i,t as a}from"./json-inspect.BxyMLl3k.js";import{t as o}from"./guide-element.B2bv0kS-.js";async function s(){let e=globalThis.WebAssembly,t=navigator.storage,n=await t?.estimate?.().catch(()=>void 0),r=`deviceMemory`in navigator?Number(navigator.deviceMemory):0,i=n?.quota===void 0?void 0:n.quota-(n.usage??0),a={wasm:!!e,worker:`Worker`in globalThis,jspi:!!e&&`Suspending`in e&&`promising`in e,opfs:!!t?.getDirectory&&`FileSystemFileHandle`in globalThis,shared:globalThis.crossOriginIsolated&&`SharedArrayBuffer`in globalThis,gpu:`gpu`in navigator,appleDesktop:/Mac/.test(navigator.platform)&&navigator.maxTouchPoints<2};return r>0&&(a.memoryGiB=r),i!==void 0&&(a.freeBytes=i),a}function c(e,t){if(!t.wasm)return`This browser needs WebAssembly.`;if(e===`component`)return;if(!t.worker)return`This task needs browser workers.`;if(e===`actor`)return t.opfs?void 0:`Storage is unavailable. Use a temporary session.`;if(e===`webgpu`)return t.gpu?void 0:`Use a browser with WebGPU, or choose a hosted model.`;if(e===`macos`&&(!t.appleDesktop||!t.gpu))return`Open this on an eligible Mac with WebGPU.`;if(e!==`macos`&&!t.jspi)return`Update your browser to run Linux here, or choose a cloud.`;if((e===`android`||e===`workerd`)&&!t.opfs)return`Enable site storage for this virtual disk.`;if(e===`android`&&(t.memoryGiB??4)<4)return`Use a device with at least 4 GB of memory.`;let n=e===`android`?125e7:e===`workerd`?25e7:0;if(t.freeBytes!==void 0&&t.freeBytes<n)return`Free some browser storage before starting this task.`}var l=/^sha256:[a-f0-9]{64}$/u,u=/^[a-z0-9][a-z0-9._-]*$/u;function d(n){if(!t(n))throw TypeError(`Browser WIT runtime manifest must be an object`);if(n.schemaVersion!==`hobo.browser-wit-runtime/v1`)throw TypeError(`Browser WIT runtime schemaVersion is invalid`);if(n.witWorld!==`hobo:try/browser-station@0.1.0`||!e(n.entryModule)||!n.entryModule.endsWith(`.js`)||!u.test(n.entryModule)||!h(n.componentDigest)||!h(n.sourceDigest)||!h(n.buildDigest))throw TypeError(`Browser WIT runtime provenance is invalid`);let r=f(n.assets,n.entryModule),i=p(n.assetDigests,r),a=m(n.toolchain);return{schemaVersion:`hobo.browser-wit-runtime/v1`,entryModule:n.entryModule,componentDigest:n.componentDigest,sourceDigest:n.sourceDigest,buildDigest:n.buildDigest,witWorld:`hobo:try/browser-station@0.1.0`,toolchain:a,assets:r,assetDigests:i}}function f(t,n){if(!a(t)||t.length===0)throw TypeError(`Browser WIT runtime assets are invalid`);let r=[];for(let n of t){if(!e(n)||!u.test(n))throw TypeError(`Browser WIT runtime assets are invalid`);r.push(n)}if(new Set(r).size!==r.length||!r.includes(n))throw TypeError(`Browser WIT runtime assets are invalid`);return r}function p(e,n){if(!t(e)||Object.keys(e).sort().join(`\0`)!==[...n].sort().join(`\0`))throw TypeError(`Browser WIT runtime assetDigests are invalid`);let r={};for(let t of n){let n=e[t];if(!h(n))throw TypeError(`Browser WIT runtime assetDigests are invalid`);r[t]=n}return r}function m(n){if(!t(n)||!e(n.jco)||!e(n.componentizeJs)||!e(n.esbuild)||n.quickjsWasi!==void 0&&!e(n.quickjsWasi))throw TypeError(`Browser WIT runtime toolchain is invalid`);let r={jco:n.jco,componentizeJs:n.componentizeJs,esbuild:n.esbuild};return n.quickjsWasi===void 0?r:{...r,quickjsWasi:n.quickjsWasi}}function h(t){return e(t)&&l.test(t)}async function g(e,t=fetch){let n=new URL(`${e.replace(/\/$/u,``)}/manifest.json`,globalThis.document===void 0?`https://example.invalid/`:document.baseURI);try{return(await t(n,{credentials:`same-origin`})).ok}catch{return!1}}async function _(e,t=`standalone`){let n=new URL(`${e.assetBaseUrl.replace(/\/$/u,``)}/manifest.json`,document.baseURI),r=await fetch(n,{credentials:`same-origin`,redirect:`error`,signal:AbortSignal.timeout(3e4)});if(!r.ok)throw Error(`Browser WIT runtime manifest unavailable (${r.status})`);let i=d(await r.json());if(e.expectedSourceDigest!==void 0&&i.sourceDigest!==e.expectedSourceDigest)throw Error(`Browser trial source changed`);let a=i.assets.filter(e=>e.endsWith(`.wasm`)),o=te(i.entryModule,i,n),s=Promise.all(a.map(async e=>({name:e,bytes:await te(e,i,n)}))),c=t===`frame`?async function(){try{return(await s).map(({name:e,bytes:t})=>({name:e,blob:new Blob([t],{type:`application/wasm`})}))}catch(e){return e instanceof Error?e:Error(String(e))}}():void 0,[l,u]=await Promise.all([o,c?null:s]),f=function(e){let t=function(e){return JSON.stringify(e).replaceAll(`<`,`\\u003c`)}({exampleId:e.exampleId,title:e.title,ui:e.ui,stationId:e.stationId,targetLabel:e.targetLabel,runtime:e.runtime,restored:e.restored,componentDigest:e.manifest.componentDigest,entryModuleSource:e.entryModuleSource,wasmAssets:e.wasmAssets});return`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>${v(e.title)} · ${v(e.targetLabel)}</title>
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
    button:disabled { opacity: .6; cursor: default }
    .controls input[type=search] { flex-basis: 100% }
    #result.total { font-size: 2.5rem; line-height: 1.1; font-weight: 700; font-variant-numeric: tabular-nums }
    #result :is(ol, ul) { margin: .5rem 0; padding-inline-start: 1.6rem }
    #result ul { list-style: none; padding: 0 }
    #result ul li { display: flex; align-items: center; justify-content: space-between; gap: .5rem }
    #result li { padding-block: .35rem; border-top: 1px solid GrayText }
    #result li button { font-size: .9rem; padding-inline: .55rem }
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
      <div>${v(e.targetLabel)} · <span id="status">Starting…</span></div>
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

    function requestFrameAssets() {
      return new Promise(resolve => {
        const channel = new MessageChannel();
        channel.port1.onmessage = event => {
          channel.port1.close();
          resolve(event.data);
        };
        parent.postMessage({
          source: "hobo-browser-station", stationId: config.stationId, status: "assets"
        }, "*", [channel.port2]);
      });
    }
    function decodeBase64(value) {
      if (Uint8Array.fromBase64) return Uint8Array.fromBase64(value);
      const binary = atob(value);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes;
    }
    function route(action) {
      return config.runtime.routes.find((candidate) => candidate.action === action);
    }
    function control(label, run, parent = controls) {
      const element = document.createElement("button");
      element.textContent = label;
      element.addEventListener("click", run);
      parent.append(element);
      return element;
    }
    function button(label, action, body) {
      return control(label, () => call(action, body ? body() : undefined));
    }
    function input(placeholder, type = "text") {
      const element = document.createElement("input");
      element.type = type;
      element.autocomplete = "off";
      element.spellcheck = false;
      element.placeholder = placeholder;
      element.setAttribute("aria-label", placeholder);
      element.addEventListener("keydown", (event) => {
        if (type === "text" && event.key === "Enter" && !event.isComposing) controls.querySelector("button")?.click();
      });
      controls.append(element);
      return element;
    }
    let subtract, reset, search, next;
    let serving = "";
    function showItems(items) {
      const notes = config.ui === "notes";
      const query = search?.value.trim().toLowerCase();
      const rows = query ? items.filter(item => item.text.toLowerCase().includes(query)) : items;
      result.replaceChildren();
      if (notes) {
        if (!rows.length) result.textContent = items.length ? "No matching notes." : "Add your first note above.";
      } else {
        next.disabled = items.length === 0;
        if (serving) {
          const current = document.createElement("strong");
          current.textContent = "Now serving " + serving;
          result.append(current);
        }
        const waiting = document.createElement("div");
        waiting.textContent = items.length ? items.length + " waiting" : "No one is waiting.";
        result.append(waiting);
      }
      if (!rows.length) return;
      const list = document.createElement(notes ? "ul" : "ol");
      for (const item of rows) {
        const row = document.createElement("li");
        const text = document.createElement("span");
        text.textContent = notes ? item.text : item.message;
        row.append(text);
        if (notes) {
          const remove = control("Remove", async () => {
            const removed = await call("delete", { id: item.id });
            if (removed?.status !== 200) return;
            await call("list");
            search.focus({ preventScroll: true });
          }, row);
          remove.className = "secondary";
          remove.setAttribute("aria-label", "Remove " + item.text);
        }
        list.append(row);
      }
      result.append(list);
    }
    async function mountList() {
      const notes = config.ui === "notes";
      const field = input(notes ? "New note" : "Nickname");
      field.maxLength = notes ? 240 : 48;
      control(notes ? "Add note" : "Join line", async () => {
        const value = field.value.trim();
        if (!value) return field.focus();
        const added = notes ? await call("create", { text: value }) : await call("enqueue", { message: value });
        if (!added || added.status >= 400) return;
        field.value = "";
        if (notes) search.value = "";
        await call("list");
        field.focus();
      });
      if (notes) {
        search = input("Search notes", "search");
        search.addEventListener("input", () => call("list"));
      } else {
        next = control("Call next", async () => {
          const called = await call("drain");
          if (called?.status !== 200) return;
          serving = called.body.item?.message ?? "";
          await call("list");
          if (next.disabled) field.focus();
        });
        next.className = "secondary";
      }
      await call("list", undefined, true);
    }
    function show(response) {
      const raw = JSON.stringify(response.body, null, 2);
      document.querySelector("#response").textContent = raw;
      if (response.status >= 400) {
        result.textContent = "That didn’t work. Try again.";
      } else if (config.ui === "counter") {
        const count = response.body.count;
        result.className = "total";
        result.textContent = "Total " + count;
        subtract.disabled = reset.disabled = count === 0;
      } else if (config.ui === "notes" || config.ui === "queue") {
        if (response.body.items) showItems(response.body.items);
      } else if (config.ui === "hello") {
        result.className = "greeting";
        result.textContent = response.body.greeting;
      } else if (config.ui === "todos") {
        if (!response.body.items) return;
        const focused = result.querySelector('input:focus')?.dataset.taskId;
        result.replaceChildren();
        if (!response.body.items.length) result.textContent = "Add your first task above.";
        for (const item of response.body.items) {
          const row = document.createElement("label");
          const box = document.createElement("input");
          box.type = "checkbox";
          box.dataset.taskId = String(item.id);
          box.checked = item.completed;
          box.addEventListener("change", async () => {
            const updated = await call("toggle", { id: item.id });
            if (updated?.status === 200) {box.checked = updated.body.completed;await persist();}
          });
          const text = document.createElement("span");
          text.textContent = item.text;
          row.append(box, text);
          result.append(row);
          if (focused === box.dataset.taskId) box.focus({ preventScroll: true });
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
    async function call(action, body, required = false) {
      const match = route(action);
      if (!match) {
        if (required) throw new Error("Missing app action");
        return null;
      }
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
	      const assets = config.wasmAssets ?? await requestFrameAssets();
	      for (const asset of assets) {
	        const blob = asset.blob ?? new Blob([decodeBase64(asset.base64)], { type: "application/wasm" });
	        const assetUrl = URL.createObjectURL(blob);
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
        button("Add one", "increment", () => ({ by: 1 }));
        subtract = button("Subtract one", "increment", () => ({ by: -1 }));
        reset = button("Clear total", "reset");
        subtract.className = reset.className = "secondary";
		await call("read", undefined, true);
      } else if (config.ui === "hello") {
        const name = input("Optional name");
        button("Greet", "greet", () => ({ name: name.value }));
        await call("greet", {}, true);
      } else if (config.ui === "todos") {
        for(const task of config.restored ?? [])await call("create",task,true);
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
      } else if (config.ui === "notes" || config.ui === "queue") {
        await mountList();
      } else if (config.ui === "saas") {
        await mountSaasUi();
      } else {
        throw new Error("Unsupported app");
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
</html>`}({...e,entryModuleSource:new TextDecoder().decode(l),wasmAssets:u?.map(({name:e,bytes:t})=>({name:e,base64:ee(t)}))??null,manifest:i}),p=URL.createObjectURL(new Blob([f],{type:`text/html`}));return{url:p,frameAssets:c,evidence:{componentModel:!0,componentDigest:i.componentDigest,witWorld:i.witWorld,toolchain:i.toolchain},revoke:()=>URL.revokeObjectURL(p)}}function v(e){return e.replaceAll(`&`,`&amp;`).replaceAll(`<`,`&lt;`).replaceAll(`>`,`&gt;`).replaceAll(`"`,`&quot;`)}function ee(e){if(e.toBase64)return e.toBase64();let t=[];for(let n=0;n<e.length;n+=32768)t.push(String.fromCharCode(...e.subarray(n,n+32768)));return btoa(t.join(``))}async function te(e,t,n){let r=await fetch(new URL(e,n),{redirect:`error`,signal:AbortSignal.timeout(6e4),credentials:`same-origin`});if(!r.ok)throw Error(`Browser WIT asset ${e} unavailable (${r.status})`);let i=new Uint8Array(await r.arrayBuffer());if(`sha256:${function(e){return[...e].map(e=>e.toString(16).padStart(2,`0`)).join(``)}(new Uint8Array(await crypto.subtle.digest(`SHA-256`,i)))}`!==t.assetDigests[e])throw Error(`Browser WIT asset digest mismatch: ${e}`);return i}function ne(e,t,n){return new Promise((r,i)=>{let a,o=!1,s=!n.frameAssets;function c(){a=window.setTimeout(()=>u(Error(`station bootstrap timed out: ${t}`)),2e4)}n.frameAssets?n.frameAssets.then(e=>{o||(e instanceof Error?u(e):c())}):c();let l=r=>{if(r.source!==e.contentWindow||r.data?.source!==`hobo-browser-station`||r.data?.stationId!==t)return;let i=r.ports[0];r.data.status===`assets`&&n.frameAssets&&i?n.frameAssets.then(e=>{try{o||s||e instanceof Error||(i.postMessage(e),s=!0)}catch(e){u(e instanceof Error?e:Error(String(e)))}finally{i.close()}}):u(r.data.status===`ready`&&s?void 0:Error(r.data.message??`station failed: ${t}`))};function u(e){o=!0,window.clearTimeout(a),window.removeEventListener(`message`,l),e?i(e):r()}window.addEventListener(`message`,l),e.src=n.url})}async function re(e){return new Promise(t=>{let n=new Worker(`${e}browser/probe.js`,{type:`module`});function r(e){clearTimeout(i),n.terminate(),t(e)}let i=setTimeout(()=>r(),4e3);n.onerror=()=>r(),n.onmessage=({data:e})=>r(e)}).catch(()=>void 0)}async function ie(e){let t=await s(),[n,r]=await Promise.all([t.wasm&&`randomUUID`in crypto&&g(`${e}runtime`),t.worker?re(e):void 0]),i=!!r&&t.worker,a=!!r?.opfs&&t.opfs&&!!await navigator.storage?.getDirectory?.().catch(()=>void 0),o={...t,worker:i,opfs:a},l=new Set;return n&&l.add(`hello`),i&&`BroadcastChannel`in globalThis&&crypto.subtle&&l.add(`ci`),!c(`oci-arm64`,o)&&crypto.subtle&&l.add(`sandbox`),!c(`oci-arm64`,o)&&crypto.subtle&&a&&r?.cache&&`serviceWorker`in navigator&&l.add(`nod`),t.wasm&&r?.simd&&(l.add(`gateway`),n&&a&&l.add(`agent`)),!c(`workerd`,o)&&crypto.subtle&&r?.cache&&`DecompressionStream`in globalThis&&l.add(`workerd`),!c(`native-arm64`,o)&&crypto.subtle&&document.createElement(`canvas`).getContext(`2d`)&&l.add(`native`),{result:l,storage:a}}function y(r){if(!a(r)||r.length>200)throw Error(`A demo list can have up to 200 tasks.`);return r.map(r=>{if(!t(r)||!e(r.text)||!r.text.trim()||r.text.length>160||!n(r.completed))throw Error(`Check each task is 1–160 characters.`);return{text:r.text,completed:r.completed}})}function b(e,t=`todo`){let n=!1,r={revision:0,value:[]},i=Promise.resolve();function a(n){let i=()=>new Promise((i,a)=>{let o=new Worker(e+`browser/state.js`,{type:`module`}),s=setTimeout(()=>c(Error(`Storage timed out. Reopen the list.`)),12e3);function c(e,t){clearTimeout(s),o.terminate(),e||!t?a(e??Error(`Storage unavailable.`)):i(t)}o.onerror=()=>c(Error(`Could not open the local database.`)),o.onmessage=({data:e})=>c(e.error?Error(e.error):null,e.result),o.postMessage({kind:t,revision:r.revision,tasks:n})});return navigator.locks?navigator.locks.request(`hobo-examples`,i):i()}return{open:async function(e=!0){if(!e||c(`actor`,await s()))n=!0;else try{r=await a()}catch(e){if(e instanceof Error&&/denied|not allowed|unavailable|securityerror/i.test(e.message))n=!0;else throw e}return r.value},save:function(e){let t=i.then(async()=>{let t=y(e);r=n?{revision:r.revision+1,value:t}:await a(t)});return i=t.catch(()=>{}),t},get value(){return r.value},get durable(){return!n},get idle(){return i}}}function x(e){let t=``;for(let n of e)t+=String.fromCharCode(n);return btoa(t).replaceAll(`+`,`-`).replaceAll(`/`,`_`).replace(/=+$/,``)}async function ae(e){let t=await crypto.subtle.generateKey({name:`AES-GCM`,length:256},!0,[`encrypt`]),n=crypto.getRandomValues(new Uint8Array(12)),r=new TextEncoder().encode(JSON.stringify(y(e))),i=await crypto.subtle.encrypt({name:`AES-GCM`,iv:n},t,r);return{key:x(new Uint8Array(await crypto.subtle.exportKey(`raw`,t))),snapshot:x(n)+`.`+x(new Uint8Array(i))}}function oe(e,t,n){let r=o(e,`[name=include-tasks]`),i=o(e,`[name=task-file]`),a=o(e,`[data-export-tasks]`);async function s(){let e=n();return e.length?e:b(t).open()}async function c(){let e=i.files?.[0];if(!e)return s();if(e.size>2e5)throw Error(`Choose a HoBo task file under 200 KB.`);try{return y(JSON.parse(await e.text()))}catch{throw Error(`Choose a valid HoBo task file.`)}}return i.addEventListener(`change`,()=>{r.checked=!!i.files?.length}),a.onclick=async()=>{try{let e=await s();if(!e.length)throw Error(`Add a task in this browser first.`);let t=document.createElement(`a`);t.href=URL.createObjectURL(new Blob([JSON.stringify(e)],{type:`application/json`})),t.download=`HoBo-tasks.json`,t.click(),setTimeout(()=>URL.revokeObjectURL(t.href),5e3),a.textContent=e.length+` saved · Download again`}catch(e){a.textContent=e instanceof Error?e.message:`Could not save tasks.`}},async()=>{if(!r.checked)return;let e=await c();if(!e.length)throw Error(`Choose your task file or uncheck “Include my tasks”.`);return e}}async function S(e,t,n,r,i=e+`browser/model.js`,a){if(!t.at(-1)?.content.trim())throw Error(`Enter a question.`);let o=await s(),l=c(`component`,o);if(l||!o.worker)throw Error(l??`Enable browser workers to use a local model.`);return r?.throwIfAborted(),new Promise((e,o)=>{let s=new Worker(i,{type:`module`}),c=()=>u(`Stopped.`),l=setTimeout(()=>u(`The model took too long. Check your connection and try again.`),24e4);function u(e){clearTimeout(l),r?.removeEventListener(`abort`,c),s.terminate(),e&&o(Error(e))}r?.addEventListener(`abort`,c),n(`Loading SmolLM2 on this device…`),s.onerror=()=>u(`The model worker could not start.`),s.onmessage=({data:t})=>{if(t.error)return u(`Could not load SmolLM2. Check access to Hugging Face and jsDelivr, or choose a cloud model.`);t.answer?(u(),e(t.answer)):n(t.progress<100?`Loading model · `+t.progress+`%`:`Generating on this device…`)},s.postMessage({messages:t,items:a})})}var C=`hobo:receipt:`,w=new Map;function se(e){try{for(let e=0;e<localStorage.length;e++){let t=localStorage.key(e);if(!t?.startsWith(C))continue;let n=localStorage.getItem(t);n&&w.set(t.slice(13),n)}}catch{}return e?[w.get(e)??``]:Array.from(w.values()).slice(-8)}function ce(e){let n=document.querySelector(`[data-guide]`)?.dataset.base;if(!n)throw Error(`Missing examples URL.`);return new Promise((r,i)=>{let a=new Worker(n+`challenge.mjs`,{type:`module`}),o=()=>{a.terminate(),clearTimeout(c)},s=()=>{o(),i(Error(`Cloudflare verification failed. Nothing was published.`))},c=setTimeout(s,12e4);a.onerror=s,a.onmessage=e=>{if(!t(e.data))return s();o(),r(e.data)},a.postMessage(e)})}async function le(n,r,i){let a=se(e(r.id)?r.id:``),o={body:r,receipts:a};if(n===`deploy`){try{localStorage.setItem(`hobo:storage-check`,`1`),localStorage.removeItem(`hobo:storage-check`)}catch{throw Error(`Allow site storage to save your private claim before publishing.`)}if(r.provider===`cloudflare`){let{data:e}=await i(`challenge`,{body:{provider:r.provider,consent:r.consent===!0},receipts:[]});if(!t(e))throw Error(`Missing Cloudflare verification.`);o={...o,proof:await ce(e)}}}let{data:s,receipt:c,active:l}=await i(n,o);if(!t(s))throw Error(`Invalid server response.`);if(e(c)&&e(s.id)){w.set(s.id,c);try{localStorage.setItem(C+s.id,c)}catch{}}if(n===`list`&&Array.isArray(l)){for(let[e,t]of w)if(a.includes(t)&&!l.includes(e)){w.delete(e);try{localStorage.removeItem(C+e)}catch{}}}return s}var ue=[`nod`,`hello`,`agent`,`workerd`,`native`];function T(e){return ue.some(t=>t===e)}function de(e){return e===`agent`}var et={hello:`Welcome page`,agent:`Packing assistant`,workerd:`Seat booking`,native:`Camp checklist`,nod:`Nod`},tt=[`cloudflare`,`netlify`,`vercel`],E={cloudflare:{label:`Cloudflare`,claimHost:`dash.cloudflare.com`,siteSuffix:`.workers.dev`,claimPhrase:`Claim before`,anonymous:!0,pricing:`https://developers.cloudflare.com/workers/platform/pricing/`,terms:`https://www.cloudflare.com/terms/`,privacy:`https://www.cloudflare.com/privacypolicy/`,tokens:``},netlify:{label:`Netlify`,claimHost:`app.netlify.com`,siteSuffix:`.netlify.app`,claimPhrase:`Claim by about`,anonymous:!0,pricing:`https://www.netlify.com/pricing/`,terms:`https://www.netlify.com/legal/terms-of-use/`,privacy:`https://www.netlify.com/privacy/`,tokens:`https://app.netlify.com/user/applications#personal-access-tokens`},vercel:{label:`Vercel`,claimHost:`vercel.com`,siteSuffix:`.vercel.app`,claimPhrase:``,anonymous:!1,pricing:`https://vercel.com/pricing`,terms:`https://vercel.com/legal/terms`,privacy:`https://vercel.com/legal/privacy-policy`,tokens:`https://vercel.com/account/settings/tokens`}};function nt(e){return tt.some(t=>t===e)}function D({expiresAt:e}){return e!==void 0&&!(Date.parse(e)>Date.now())}function rt(e,t,n){let r=new URL(e);if(!(n?r.hostname===E[t].claimHost:r.hostname.endsWith(E[t].siteSuffix))||r.protocol!==`https:`||r.port||r.username||r.password)throw Error(`The provider returned an unexpected address.`);return r.href}async function O(n,i){let a;try{a=await fetch(`/api/live/`+n,{method:`POST`,mode:`same-origin`,credentials:`same-origin`,redirect:`error`,cache:`no-store`,headers:{"Content-Type":`application/json`,"X-HoBo-Example":`1`},body:JSON.stringify(i),signal:AbortSignal.timeout(21e4)})}catch{throw Error(`Connection lost. Reload to find any saved claims. Check the provider before retrying.`)}if(!a.headers.get(`content-type`)?.includes(`application/json`))throw Error(`Open the HoBo companion to continue.`);let o=r(await a.text());if(!t(o))throw Error(`Invalid companion response.`);if(!a.ok&&t(o.data)&&e(o.data.error))throw Error(o.data.error);if(!a.ok)throw Error(e(o.error)?o.error:`The request failed.`);return o}async function k(e,t={}){return document.querySelector(`[data-guide][data-edge]`)?await le(e,t,O):await O(e,t)}function it(e){let t=new URL(e);if(t.origin!==`https://github.com`||t.username||t.password)throw Error(`Unexpected GitHub URL.`);return t.href}function A(e,t){let n=document.createElement(`a`);return n.href=t,n.target=`_blank`,n.rel=`noopener noreferrer`,n.textContent=e,n}function at(e,t,n){let r=E[e.provider].label,i=document.createElement(`div`),a=document.createElement(`strong`),o=document.createElement(`p`),s=document.createElement(`div`);s.className=`copy-actions`,i.append(a,o,s);let c=D(e);if(a.textContent=r+(c?` · Claim window ended`:e.verified?T(e.kind)?` · Your site is live`:` · Relay online`:` · Unconfirmed`),c)return i;let l=e.url&&rt(e.url,e.provider,!1),u=e.expiresAt?new Date(e.expiresAt).toLocaleTimeString([],{hour:`numeric`,minute:`2-digit`,timeZoneName:`short`}):void 0;o.textContent=(e.error?e.error+` `:``)+(u?`${E[e.provider].claimPhrase} ${u}. Copy the private link before closing HoBo.`:`In your ${r} account.`);let d=document.createElement(`small`);d.setAttribute(`role`,`status`),i.append(d);function f(t,n,r=s){let i=document.createElement(`button`);i.type=`button`,i.textContent=t,i.addEventListener(`click`,async()=>{i.disabled=!0;try{if(D(e))throw Error(`The claim window ended.`);await n()}catch(e){d.textContent=e instanceof Error?e.message:`Try again.`}finally{i.disabled=!1}}),r.append(i)}if(l&&e.verified&&T(e.kind)){let t=e.encrypted?sessionStorage.getItem(`hobo-key-`+e.id):null,n=new URL(l);t?(n.hash=`key=`+t,s.append(A(`Open my list`,n.href)),f(`Copy list link`,async()=>{await navigator.clipboard.writeText(n.href),d.textContent=`Keep this link private. It unlocks your saved tasks.`})):(s.append(A(`Open site`,l)),e.encrypted&&(o.textContent+=` Use the private list link from the original tab to restore tasks.`))}l&&!e.verified&&f(`Check again`,t);async function p(){return rt((await n(`claim`,{id:e.id})).url,e.provider,!0)}if(f(u?`Claim on `+r:`Manage on `+r,async()=>{let e=window.open(`about:blank`,`_blank`);if(!e)throw Error(`Allow a new tab or copy the claim link.`);e.opener=null;try{let t=await p();e.location.replace(t),u&&(d.textContent=`Finish signing in with `+r+` to take ownership.`)}catch(t){throw e.close(),t}}),u&&f(`Copy claim link`,async()=>{await navigator.clipboard.writeText(await p()),d.textContent=`Private claim link copied. Open it in your browser to finish.`}),l&&!T(e.kind)&&e.verified){let t=document.createElement(`details`),r=document.createElement(`summary`);r.textContent=`Use this relay in your app`;let a=document.createElement(`p`);a.textContent=`Save the endpoint and secret key before closing HoBo. Send the key as a Bearer token.`,t.append(r,a);let o=document.createElement(`div`);o.className=`copy-actions`,t.append(o),i.append(t),f(`Copy endpoint`,async()=>{await navigator.clipboard.writeText(new URL(`/run`,l).href),d.textContent=`Copied the private relay endpoint.`},o),f(`Copy relay key`,async()=>{let{token:t}=await n(`access`,{id:e.id});await navigator.clipboard.writeText(t),d.textContent=`Copied the relay key. Save it privately before this session ends.`},o)}return i}var j={kilo:`Kilo`,openrouter:`OpenRouter`,vercel:`Vercel`,anthropic:`Anthropic`,openai:`OpenAI`},M={pi:{name:`Pi`,port:4313},fx:{name:`fx`,port:4314},opencode:{name:`OpenCode`,port:4315}},ot={kilo:[],openrouter:[`pi`],vercel:[`pi`,`fx`,`opencode`],anthropic:[`pi`,`opencode`],openai:[`pi`,`opencode`]},st=e=>Object.hasOwn(j,e),ct=e=>Object.hasOwn(M,e),N={answers:{},busy:[]},P=[`browser`,`kilo`,`openrouter`,`vercel`,`anthropic`,`openai`],F={kilo:`kilo-auto/free`,openrouter:`nvidia/nemotron-3-ultra-550b-a55b:free`},I={...F,vercel:`recursive/flint-v1.1`},lt=new Map([[I.kilo,`Free models`],[I.openrouter,`Nemotron 3 Ultra`],[I.vercel,`Flint 1.1`]]),L=e=>Object.hasOwn(F,e),R=e=>e===`browser`?`This browser`:j[e],z={id:`all`,title:`Use every target`,detail:`Share chats across every target that’s ready. Skip any that’s busy.`},B=[z,{id:`free`,title:`Free models only`,detail:`Share chats across every target that’s free.`},{id:`private`,title:`Keep chats on this device`,detail:`Only use SmolLM2 in this browser. Its answers are simpler.`}],V=e=>(B.find(t=>t.id===e)??z).id;function H(e,t){if(t.off.has(e))return`Off`;if(e===`browser`)return;if(t.rule===`private`)return`Blocked`;let n=t.connections.get(e);if(!L(e))return t.rule===`free`&&!n?.free?`Blocked`:n?void 0:`Add key`}function U(e){let t=P.filter(t=>!H(t,e)),n=t.flatMap(t=>{if(t===`browser`)return[];let n=e.connections.get(t);return n&&(n.free||e.rule!==`free`)?[n]:L(t)?[{tag:t,model:F[t]}]:[]});return t.includes(`browser`)?[...n,{tag:`browser`}]:n}function ut(e,t){if(e.delete(`ai`),e.delete(`ai-off`),!t)return;let{rule:n,off:r}=t;n!==z.id&&e.set(`ai`,n),r.size&&e.set(`ai-off`,[...r].join(`,`))}function W(e){let t=e.get(`ai-off`)?.split(`,`)??[];return{rule:V(e.get(`ai`)),off:new Set(P.filter(e=>t.includes(e)))}}var G=e=>U({...W(new URLSearchParams(e)),connections:new Map});function dt(e,t,n){let r=o(e,`[role=status]`),i=o(e,`[data-screen]`),a=o(e,`canvas`),l=a.getContext(`2d`);if(!l)throw Error(`This browser cannot draw the camp display.`);let u=l,d=e.querySelectorAll(`[data-key]`);r.dataset.note??=r.textContent??``;let f=r.dataset.note,p,m,h=!1;function g(t=f){clearTimeout(m),p?.terminate(),p=void 0,i.inert=!0,e.setAttribute(`aria-busy`,`false`),r.textContent=t}g(),e.setAttribute(`aria-busy`,`true`);function _(e){p?.postMessage(`Digit`+e)}for(let e of d)e.onclick=()=>_(Number(e.dataset.key));return i.onkeydown=e=>{[`1`,`2`,`3`].includes(e.key)&&!e.repeat&&_(Number(e.key))},a.onclick=e=>{let t=a.getBoundingClientRect(),n=(e.clientX-t.left)*320/t.width,r=(e.clientY-t.top)*150/t.height;n>185&&r>10&&r<118&&_(1+Math.floor((r-10)/36))},async function(){let a=c(`native-arm64`,await s());if(!h){if(a)return g(a);r.textContent=`Opening the camp checklist…`,p=new Worker(t+`browser/native.js`,{type:`module`}),m=setTimeout(()=>g(`The display took too long to open.`),3e4),p.onerror=()=>g(`The native app could not start.`),p.onmessage=({data:t})=>{if(t.error)return g(t.error);let a=new ImageData(new Uint8ClampedArray(t.pixels),320,150);u.putImageData(a,0,0),n([[0,1,2].reduce((e,t)=>a.data[(41161+t*35)*4]===54?e|1<<t:e,0)]),i.inert&&(clearTimeout(m),i.inert=!1,e.setAttribute(`aria-busy`,`false`),r.textContent=`Choose an item or press 1, 2 or 3.`)}}}().catch(()=>{h||g(`Could not open Linux. Close the preview and try again.`)}),()=>{h=!0,g()}}function en(e){if(new URL(e,self.location.href).origin===self.location.origin)return new Worker(e,{type:`module`});let t=URL.createObjectURL(new Blob([`import ${JSON.stringify(e)};`],{type:`text/javascript`}));return new Worker(t,{type:`module`})}function tn(e){let t=e,n=new Set;return{set(e){t=e;for(let e of n)e(t)},follow(e){return n.add(e),e(t),()=>{n.delete(e)}}}}var nn=tn(G(``)),K=tn(N),rn=`hobo-nod-offer`,an=1536;async function on(e,t){let n;try{return await Promise.race([e,new Promise((e,r)=>{n=setTimeout(()=>r(Error(t)),3e4)})])}finally{n!==void 0&&clearTimeout(n)}}function sn(e,t){let n=t=>{if(!t)return;let n=new MessageChannel;try{e.postMessage({type:`connect`},[n.port1]),t.postMessage(rn,[n.port2])}catch(e){throw n.port1.close(),n.port2.close(),e}},r=e=>{if(e.data===`hobo-nod-port`)try{n(e.source instanceof ServiceWorker?e.source:t.active)}catch{}};navigator.serviceWorker.addEventListener(`message`,r);try{n(t.active)}catch(e){throw navigator.serviceWorker.removeEventListener(`message`,r),e}return()=>navigator.serviceWorker.removeEventListener(`message`,r)}async function cn(e,t){let n=await on(navigator.serviceWorker.register(e,{scope:t}),`Nod's page service did not register in time.`);await on(n.update(),`Nod's page service did not update in time.`).catch(()=>void 0);let r=n.installing??n.waiting??n.active;if(!r)throw Error(`Nod's page service could not start.`);return r.state!==`activated`&&await new Promise((e,t)=>{let n=!1,i,a=a=>{n||(n=!0,clearTimeout(i),r.removeEventListener(`statechange`,o),a?t(a):e())},o=()=>{r.state===`activated`?a():r.state===`redundant`&&a(Error(`Nod's page service could not start.`))};i=setTimeout(()=>a(Error(`Nod's page service did not start in time.`)),3e4),r.addEventListener(`statechange`,o),o()}),n}async function ln({assets:e,scope:t},n,r){let i=c(`oci-arm64`,await s());if(i)throw Error(i);if(!(`serviceWorker`in navigator))throw Error(`This browser cannot serve Nod's pages. Try a current Chrome, Edge, Firefox or Safari.`);!await navigator.storage?.persist?.().catch(()=>!1)&&!await navigator.storage?.persisted?.()&&n.step(`This browser may clear Nod's data when it needs space.`);let a=await cn(`${t}sw.js`,t);r.throwIfAborted();let o=en(`${e}browser/nod-kernel.js`),l=()=>{},u=()=>{},d,f,p,m;return await new Promise((e,t)=>{r.addEventListener(`abort`,()=>t(r.reason),{once:!0}),m=setTimeout(()=>t(Error(`The Linux machine did not start in time. Recent data may not have been saved.`)),36e5),o.onerror=()=>{let e=`The Linux machine stopped unexpectedly. Recent data may not have been saved.`;p=e,d?.(e),t(Error(e))},o.onmessage=({data:r})=>{if(r.type===`step`)return n.step(r.text);if(r.type===`model`)return n.model(r.progress);if(r.type===`harness`)return n.harness(r.text);if(r.type===`report`)return K.set(r.report),n.answered(r.report);if(r.type===`error`)return p=r.message,d?.(r.message),t(Error(r.message));if(r.type===`stopped`)return d?.(r.error);try{l=sn(o,a),e()}catch(e){t(e)}},K.set(N),u=nn.follow(e=>o.postMessage({type:`routes`,routes:e})),o.postMessage({type:`start`,memoryMiB:an})}).finally(()=>{m!==void 0&&clearTimeout(m)}).catch(e=>{throw u(),o.terminate(),e}),{url:t,stop:()=>f||=new Promise((e,t)=>{let n=!1,r,i=i=>{n||(n=!0,r!==void 0&&clearTimeout(r),d=void 0,o.terminate(),i?t(i):e())};try{if(u(),l(),p)return i(Error(p));d=e=>e===void 0?i():i(Error(e)),r=setTimeout(()=>i(Error(`Nod did not stop in time. Recent data may not have been saved.`)),9e4),o.postMessage({type:`stop`})}catch(e){i(e instanceof Error?e:Error(String(e)))}})}}var un=Promise.resolve(``);function dn(e){let t=document.createElement(`iframe`);return t.className=`nod-frame`,t.title=`Nod`,t.src=e,t.allow=`clipboard-write`,t.referrerPolicy=`no-referrer`,t}function er(e,t,n,r){e.inert=!0;let i=new AbortController,a=un,o;function s(){let e=o;return o=void 0,e?.stop()}let c=async function(){t.textContent=`Checking for an open Nod session…`;let r=await a;i.signal.throwIfAborted();let s=``,c=`Starting Nod…`,l=()=>{i.signal.aborted||(t.textContent=[c,s].filter(Boolean).join(` · `))};l();let u=await ln(n,{step(e){c=e,l()},model(e){s=e>=100?`Model ready`:`Model ${e}%`,l()},harness(e){c=e||`Nod is running.`,l()},answered({answered:e}){o&&(c=e?`Nod is running. ${R(e)} answered.`:`Nod is running. No model could answer.`,s=``,l())}},i.signal);if(i.signal.aborted)return u.stop();o=u,e.replaceChildren(dn(u.url)),e.inert=!1,t.textContent=`Nod is running. ${r}`.trim()}().catch(async e=>{i.signal.aborted||(await s()?.catch(()=>void 0),i.signal.aborted||(t.textContent=e instanceof Error?e.message:`Nod could not start.`))}).finally(()=>{i.signal.aborted||r()});return()=>{i.abort(),e.inert=!0,e.replaceChildren(),un=Promise.all([a,c,s()]).then(([e])=>e,e=>e instanceof Error?e.message:String(e))}}function tr(e,t){let n=o(e,`[role=status]`);n.dataset.note??=n.textContent??``;let r=n.dataset.note,i=er(o(e,`[data-nod]`),n,{assets:t,scope:`${t}nod-app/`},()=>e.setAttribute(`aria-busy`,`false`));return()=>{i(),n.textContent=r}}var nr=[`tent`,`water`,`map`,`sunscreen`,`flashlight`,`jacket`,`passport`,`towel`,`hat`,`umbrella`,`socks`,`boots`,`charger`,`snacks`,`book`,`food`,`camera`,`phone`,`helmet`,`shoes`,`blanket`,`coat`];function rr(e,t,n,r,i){let a=o(e,`[data-trip]`),s=o(e,`[data-suggest]`),c=o(e,`[data-suggestion]`),l=o(e,`[data-edit]`),u=o(e,`[data-confirm]`),d=o(e,`[data-note]`),f=e=>{i.aborted||(d.textContent=e)};s.disabled=a.disabled=!1,e.setAttribute(`aria-busy`,`false`),u.disabled=!1,c.hidden=!0,f(`About 160 MB on first use. Your list stays here.`),a.oninput=()=>{c.hidden=!0},s.onclick=async()=>{c.hidden=!0;let r=a.value.trim();if(!r)return f(`Describe your trip first.`);s.disabled=a.disabled=!0,e.setAttribute(`aria-busy`,`true`);try{let e=n().slice(-8).map(e=>e.text.slice(0,60)).join(`, `),a=nr.filter(e=>!n().some(t=>t.text.toLowerCase().includes(e)));if(!a.length)return f(`Your list already covers the packing kit.`);let o=await S(``,[{role:`user`,content:`I am going on `+r+`. `+(e?`I already have `+e+`. `:``)+`What is the most important item I should pack?`}],f,i,t,a);if(i.aborted)return;l.value=(o.split(`
`)[0]??``).trim().slice(0,160),c.hidden=!1,f(`Check the suggestion before adding it.`)}catch(e){f(e instanceof Error?e.message:`Please try again.`)}finally{i.aborted||(s.disabled=a.disabled=!1,e.setAttribute(`aria-busy`,`false`))}},u.onclick=async()=>{let e=l.value.trim();if(!e)return f(`Enter an item first.`);if(n().some(t=>t.text.toLowerCase()===e.toLowerCase()))return f(`That item is already on your list. Edit the suggestion to add something else.`);u.disabled=s.disabled=!0;try{if(await r(e),i.aborted)return;c.hidden=!0,f(`Added to your list.`)}catch(e){f(e instanceof Error?e.message:`Please try again.`)}finally{i.aborted||(u.disabled=s.disabled=!1)}}}function ir(e,t){let n=new AbortController,r=b(t),i=o(e,`[data-items]`),a=o(e,`[data-assistant]`);function s(){if(!n.signal.aborted){i.replaceChildren();for(let e of r.value.slice(-8)){let t=document.createElement(`li`);t.textContent=e.text,e.completed&&(t.style.textDecoration=`line-through`),i.append(t)}r.value.length||(i.textContent=`Your list is empty. Ask for an idea to get started.`)}}return a.inert=!0,o(a,`[data-suggestion]`).hidden=!0,o(a,`[data-note]`).textContent=``,i.textContent=`Opening your saved list…`,r.open().then(()=>{if(!n.signal.aborted){if(!r.durable)throw Error(`Allow browser storage to save items between visits.`);s(),a.inert=!1,e.setAttribute(`aria-busy`,`false`),rr(a,t+`browser/model.js`,()=>r.value,async e=>{await r.save([...r.value,{text:e,completed:!1}]),s()},n.signal)}}).catch(t=>{n.signal.aborted||(i.textContent=t.message,e.setAttribute(`aria-busy`,`false`))}),()=>n.abort()}function ar(e,t,n){if(e.dataset.app===`agent`)return ir(e,t);if(e.dataset.app===`native`)return dt(e,t,n);if(e.dataset.app===`nod`)return tr(e,t);let r=new AbortController,i=o(e,`[role=status]`);i.dataset.initial??=i.textContent??``;let a=i.dataset.initial,l,u=o(e,`.booking`),d=e.querySelectorAll(`[data-action]`),f;function p(t=a){clearTimeout(f),l?.terminate(),l=void 0,u.inert=!0,e.setAttribute(`aria-busy`,`false`);for(let e of u.querySelectorAll(`[data-booked]`))e.removeAttribute(`data-booked`);for(let e of u.querySelectorAll(`[data-count]`))e.textContent=``;i.textContent=t}p(),e.setAttribute(`aria-busy`,`true`),async function(){try{let a=c(`workerd`,await s());if(r.signal.aborted)return;if(a)return p(a);i.textContent=`Opening the booking desk…`,l=new Worker(t+`browser/workerd.js`,{type:`module`}),f=setTimeout(()=>p(`Could not open the booking desk. Check your connection.`),12e4),l.onerror=()=>p(`The worker stopped. Close other apps and try again.`),l.onmessage=({data:t})=>{if(t.error)return p(t.error);if(t.waiting)i.textContent=`Seats are open in another tab. Close it there to continue.`;else if(t.step)i.textContent=`Checking saved seats…`;else{clearTimeout(f),u.inert=!1,e.setAttribute(`aria-busy`,`false`),n(t.counts);for(let e of d)e.disabled=!1;e.querySelectorAll(`[data-show]`).forEach((e,n)=>{let r=t.counts[n];o(e,`[data-count]`).textContent=r+` of 8 booked`,e.querySelectorAll(`i`).forEach((e,t)=>{e.toggleAttribute(`data-booked`,t<r)}),o(e,`[data-action=reserve]`).disabled=r===8,o(e,`[data-action=clear]`).disabled=r===0}),i.textContent=`Bookings are saved on this device.`}}}catch(e){p(e instanceof Error?e.message:`Unavailable.`)}}();for(let e of d)e.onclick=()=>{for(let e of d)e.disabled=!0;i.textContent=`Saving…`,f=setTimeout(()=>p(`Could not confirm the booking. Reopen to check.`),15e3),l?.postMessage({show:e.closest(`[data-show]`)?.dataset.show,action:e.dataset.action})};return()=>{r.abort(),p()}}var or=[`GET`,`POST`,`PATCH`,`DELETE`],sr=[`health`,`read`,`increment`,`reset`,`list`,`create`,`delete`,`toggle`,`enqueue`,`drain`,`greet`,`signup`,`login`,`logout`,`me`,`listProducts`,`checkout`,`listOrders`,`adminListUsers`];function cr(e,t){let n=J(e,t),r=Q(n.ui,`${t}.ui`,[`counter`,`hello`,`notes`,`todos`,`queue`,`saas`]),i=dr(n.topology,`${t}.topology`),a=new Set(i.yards.map(({id:e})=>e));if(i.homeStation.registeredYardIds.some(e=>!a.has(e))||i.junction.yardIds.some(e=>!a.has(e))||i.allowedYardIds?.some(e=>!i.junction.yardIds.includes(e)))throw TypeError(`${t}.topology references an unknown Yard`);let o=n.deployKind===void 0?`browser-wit`:Q(n.deployKind,`${t}.deployKind`,[`browser-wit`,`local-bridge`]);return{id:Y(n.id,`${t}.id`),title:Y(n.title,`${t}.title`),blurb:Y(n.blurb,`${t}.blurb`),tags:X(n.tags,`${t}.tags`),needs:X(n.needs,`${t}.needs`),ui:r,deployKind:o,entry:Y(n.entry,`${t}.entry`),sourcePath:Y(n.sourcePath,`${t}.sourcePath`),source:Y(n.source,`${t}.source`),handlersSource:n.handlersSource===void 0?``:ni(n.handlersSource,`${t}.handlersSource`),bindleContainers:ur(n.bindleContainers,`${t}.bindleContainers`),bindleWebApp:lr(n.bindleWebApp,`${t}.bindleWebApp`),appPolicy:ti(n.appPolicy,`${t}.appPolicy`),deploymentPolicy:ti(n.deploymentPolicy,`${t}.deploymentPolicy`),topology:i,runtime:ei(n.runtime,`${t}.runtime`)}}function lr(e,t){if(e==null)return null;let n=J(e,t);return{framework:Y(n.framework,`${t}.framework`),root:Y(n.root,`${t}.root`)}}function ur(e,t){if(e===void 0)return[];if(!a(e))throw TypeError(`${t} must be an array`);return e.map((e,n)=>{let r=J(e,`${t}[${n}]`);return{name:Y(r.name,`${t}[${n}].name`),image:Y(r.image,`${t}[${n}].image`)}})}function dr(e,t){let n=J(e,t),r=J(n.homeStation,`${t}.homeStation`),i=J(n.junction,`${t}.junction`);if(!a(n.yards)||n.yards.length===0)throw TypeError(`${t}.yards must be a non-empty array`);let o=n.yards.map((e,n)=>{let r=J(e,`${t}.yards[${n}]`),i={id:Y(r.id,`${t}.yards[${n}].id`),targetId:Y(r.targetId,`${t}.yards[${n}].targetId`),providerId:Y(r.providerId,`${t}.yards[${n}].providerId`),campId:Y(r.campId,`${t}.yards[${n}].campId`)};return r.moduleSpecifier===void 0?i:{...i,moduleSpecifier:Y(r.moduleSpecifier,`${t}.yards[${n}].moduleSpecifier`)}});if(new Set(o.map(({id:e})=>e)).size!==o.length)throw TypeError(`${t}.yards must have unique ids`);return{homeStation:{id:Y(r.id,`${t}.homeStation.id`),registeredYardIds:X(r.registeredYardIds,`${t}.homeStation.registeredYardIds`)},yards:o,junction:{id:Y(i.id,`${t}.junction.id`),yardIds:X(i.yardIds,`${t}.junction.yardIds`)},allowedYardIds:n.allowedYardIds===null?null:X(n.allowedYardIds,`${t}.allowedYardIds`)}}function ei(e,t){let n=J(e,t);if(n.schemaVersion!==`hobo.try-runtime/v1`)throw TypeError(`${t}.schemaVersion is invalid`);let r=J(n.resources,`${t}.resources`),i=Object.fromEntries(Object.entries(r).map(([e,n])=>{let r=J(n,`${t}.resources.${e}`);return[e,{kind:Q(r.kind,`${t}.resources.${e}.kind`,[`kv`,`queue`]),initial:r.initial??null}]}));if(!a(n.routes)||n.routes.length===0)throw TypeError(`${t}.routes must be a non-empty array`);return{schemaVersion:`hobo.try-runtime/v1`,resources:i,routes:n.routes.map((e,n)=>{let r=J(e,`${t}.routes[${n}]`),a=r.resource===void 0?void 0:Y(r.resource,`${t}.routes[${n}].resource`);if(a!==void 0&&!(a in i))throw TypeError(`${t}.routes[${n}] references an unknown resource`);let o={method:Q(r.method,`${t}.routes[${n}].method`,or),path:Y(r.path,`${t}.routes[${n}].path`),action:Q(r.action,`${t}.routes[${n}].action`,sr)};return a!==void 0&&(o.resource=a),r.key!==void 0&&(o.key=Y(r.key,`${t}.routes[${n}].key`)),o})}}function ti(e,t){let n=J(e,t),r={};return n.preferLocal!==void 0&&(r.preferLocal=ri(n.preferLocal,`${t}.preferLocal`)),n.routing!==void 0&&(r.routing=Q(n.routing,`${t}.routing`,[`local-first`,`latency-first`,`cost-first`])),n.redundancy!==void 0&&(r.redundancy=Q(n.redundancy,`${t}.redundancy`,[`none`,`active-passive`,`active-active`,`mirror`])),n.maxReplicas!==void 0&&(r.maxReplicas=ii(n.maxReplicas,`${t}.maxReplicas`,0)),n.maxConcurrent!==void 0&&(r.maxConcurrent=ii(n.maxConcurrent,`${t}.maxConcurrent`,1)),n.monthlySpendCapUsd!==void 0&&(r.monthlySpendCapUsd=Z(n.monthlySpendCapUsd,`${t}.monthlySpendCapUsd`)),n.resourcePool!==void 0&&(r.resourcePool=X(n.resourcePool,`${t}.resourcePool`).map(e=>Q(e,`${t}.resourcePool`,[`local`,`anonymous-remote`,`paid-remote`]))),r}function q(e,t){if(e===void 0)throw TypeError(`${t} is required`);return e}function J(e,n){let r=q(e,n);if(!t(r))throw TypeError(`${n} must be an object`);return r}function Y(t,n){let r=q(t,n);if(!e(r)||r.length===0)throw TypeError(`${n} must be a non-empty string`);return r}function ni(t,n){let r=q(t,n);if(!e(r))throw TypeError(`${n} must be a string`);return r}function X(t,n){let r=q(t,n);if(!a(r))throw TypeError(`${n} must be a string array`);let i=[];for(let t of r){if(!e(t))throw TypeError(`${n} must be a string array`);i.push(t)}return[...new Set(i)]}function ri(e,t){let r=q(e,t);if(!n(r))throw TypeError(`${t} must be boolean`);return r}function Z(e,t){let n=q(e,t);if(!i(n)||!Number.isFinite(n)||n<0)throw TypeError(`${t} must be a non-negative number`);return n}function ii(e,t,n){let r=Z(e,t);if(!Number.isInteger(r)||r<n)throw TypeError(`${t} must be an integer >= ${n}`);return r}function Q(t,n,r){let i=q(t,n);if(!e(i))throw TypeError(`${n} is invalid`);for(let e of r)if(e===i)return e;throw TypeError(`${n} is invalid`)}var ai=(function(){let e=typeof document<`u`&&document.createElement(`link`).relList;return e&&e.supports&&e.supports(`modulepreload`)?`modulepreload`:`preload`})(),oi=function(e){return`/HoBo/`+e},si={},$={},ci=function(e){return e.pathname.endsWith(`.css`)},li=function(e,t,n){if(t in e)return e[t];let r=n();if(!r){e[t]=void 0;return}let i=r.then(()=>{e[t]=void 0},n=>{throw delete e[t],n});return e[t]=i,i},ui=function(e,t,n){let r=Promise.resolve();if(t&&t.length>0){let e,i=document.querySelector(`meta[property=csp-nonce]`),a=i?.nonce||i?.getAttribute(`nonce`);r=function(e){return Promise.all(e.map(e=>Promise.resolve(e).then(e=>({status:`fulfilled`,value:e}),e=>({status:`rejected`,reason:e}))))}(t.map(t=>{t=oi(t,n);let r=function(e){return import.meta.resolve?new URL(import.meta.resolve(e)):new URL(e,import.meta.url)}(t),i=ci(r);return li(si,r.href,()=>{if(e===void 0){e={all:new Set,styles:new Set};let t=document.getElementsByTagName(`link`);for(let n=t.length-1;n>=0;n--){let r=t[n];e.all.add(r.href),r.rel===`stylesheet`&&e.styles.add(r.href)}}let t=i?e.styles:e.all,n=i?$[r.href]:void 0;if(!n&&t.has(r.href))return;let o=document.createElement(`link`);if(o.rel=i?`stylesheet`:ai,i||(o.as=`script`),o.crossOrigin=``,o.href=r.href,a&&o.setAttribute(`nonce`,a),n&&delete $[r.href],n?.isConnected?n.replaceWith(o):document.head.appendChild(o),i)return new Promise((e,t)=>{let n=i=>{o.removeEventListener(`load`,n),o.removeEventListener(`error`,n),i.type===`error`?($[r.href]=o,t(Error(`Unable to preload CSS for ${r}`))):e(i)};o.addEventListener(`load`,n),o.addEventListener(`error`,n)})})}).filter(e=>e!==void 0))}function i(e){let t=new Event(`vite:preloadError`,{cancelable:!0});if(t.payload=e,window.dispatchEvent(t),!t.defaultPrevented)throw e}return r.then(t=>{for(let e of t||[])e.status===`rejected`&&i(e.reason);return e().catch(i)})};async function di(e){let t=await fetch(`${e}index.json`);if(!t.ok)throw Error(`Catalog unavailable.`);let n=function(e){if(!a(e))throw TypeError(`Examples catalog must be an array`);return e.map((e,t)=>cr(e,`catalog[${t}]`))}(await t.json()).find(e=>e.id===`hello-world`);if(n?.deployKind!==`browser-wit`)throw Error(`This Bindle is unavailable.`);return n}async function ea(e,t,n,r,i){if(n.hidden=!1,n.setAttribute(`aria-busy`,`true`),t!==`hello`)return{detail:``,close:ar(n,e,i)};let a=await ta(e,n,await di(e),r.storage,r.tasks,r.changed);return n.setAttribute(`aria-busy`,`false`),{detail:`Enter a name to try your greeting.`,close:a.close}}async function ta(e,t,n,r,i,a){let o=crypto.randomUUID(),s=n.ui===`todos`?b(e):void 0;s&&(await s.open(r),s.durable||await s.save(i));let c=s?.value??[],l=await _({assetBaseUrl:`${e}runtime`,restored:c,exampleId:n.id,title:n.title,ui:n.ui,stationId:o,targetLabel:`This browser`,runtime:n.runtime},`frame`),u=document.createElement(`iframe`);u.title=n.title,u.sandbox.add(`allow-scripts`),t.append(u);try{await ne(u,o,l),t.hidden=!1}catch{throw l.revoke(),u.remove(),Error(`Couldn’t start this app here. Reload to try again.`)}function d(e){if(!s||e.source!==u.contentWindow||e.data?.source!==`hobo-tasks`||e.data.stationId!==o)return;function t(e){u.contentWindow?.postMessage({stationId:o,status:`saved`,detail:e},`*`)}t(`Saving…`),s.save(e.data.tasks).then(()=>{s.durable||a(s.value),t(s.durable?`Saved on this device`:`Temporary list`)},e=>t(`Not saved. ${e.message}`))}return window.addEventListener(`message`,d),{durable:s?.durable??!1,close(){window.removeEventListener(`message`,d),l.revoke()}}}function na(t,n){let r=new Map,i=new Set,a,o=()=>a??=ui(()=>import(`${n}deploy.mjs`),[]).catch(e=>{throw a=void 0,e});async function s(e,t={},n=``){return await(await o().catch(()=>{throw Error(`Couldn’t load the deployer. Check your connection.`)})).direct(e,t,n)}let c=(t,n={})=>e(n.id)&&i.has(n.id)?s(t,n):k(t,n),l=()=>Array.from(r.values()).filter(e=>!D(e));function u(e,t){return l().find(n=>n.kind===e&&n.provider===t)}async function d(e){let t=await c(`verify`,{id:e});return r.set(e,t),t}return{load:async function(){let{copies:e}=await k(`list`);for(let t of e)r.set(t.id,t)},restore:async function(){try{if(!sessionStorage.getItem(`hobo:direct`))return}catch{return}let{copies:e}=await s(`list`);for(let t of e)i.add(t.id),r.set(t.id,t)},find:u,publish:async function(e,t,n){if(u(e,t))throw Error(`Check your existing deployment first.`);let a=n.tasks?await ae(n.tasks):void 0;a&&(sessionStorage.setItem(`hobo-check`,`1`),sessionStorage.removeItem(`hobo-check`));let o={kind:e,provider:t,consent:!0};n.seed&&(o.seed=n.seed),n.inference&&(o.inference=n.inference),a&&(o.snapshot=a.snapshot);let c=n.server?await k(`deploy`,o):await s(`deploy`,o,n.token);return n.server||i.add(c.id),a&&sessionStorage.setItem(`hobo-key-${c.id}`,a.key),r.set(c.id,c),c},verify:d,show:function(e,n){let r=l().filter(t=>t.kind===e);t.hidden=!r.length,t.replaceChildren(...r.map(e=>at(e,async()=>{await d(e.id),n()},c)))}}}export{ue as A,st as C,k as D,A as E,S as F,oe as I,ie as L,T as M,nt as N,E as O,tt as P,s as R,ct as S,it as T,ut as _,K as a,M as b,lt as c,H as d,R as f,U as g,P as h,dn as i,de as j,et as k,F as l,B as m,ea as n,nn as o,V as p,ui as r,I as s,na as t,L as u,W as v,N as w,ot as x,G as y,c as z};