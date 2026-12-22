import{a as e,i as t,o as n,r,s as i}from"./json-inspect.DrF9dF4n.js";var a=/^sha256:[a-f0-9]{64}$/u,o=/^[a-z0-9][a-z0-9._-]*$/u;function s(e){if(!n(e))throw TypeError(`Browser WIT runtime manifest must be an object`);if(e.schemaVersion!==`hobo.browser-wit-runtime/v1`)throw TypeError(`Browser WIT runtime schemaVersion is invalid`);if(e.witWorld!==`hobo:try/browser-station@0.1.0`||!i(e.entryModule)||!e.entryModule.endsWith(`.js`)||!o.test(e.entryModule)||!d(e.componentDigest)||!d(e.sourceDigest)||!d(e.buildDigest))throw TypeError(`Browser WIT runtime provenance is invalid`);let t=c(e.assets,e.entryModule),r=l(e.assetDigests,t),a=u(e.toolchain);return{schemaVersion:`hobo.browser-wit-runtime/v1`,entryModule:e.entryModule,componentDigest:e.componentDigest,sourceDigest:e.sourceDigest,buildDigest:e.buildDigest,witWorld:`hobo:try/browser-station@0.1.0`,toolchain:a,assets:t,assetDigests:r}}function c(e,t){if(!r(e)||e.length===0)throw TypeError(`Browser WIT runtime assets are invalid`);let n=[];for(let t of e){if(!i(t)||!o.test(t))throw TypeError(`Browser WIT runtime assets are invalid`);n.push(t)}if(new Set(n).size!==n.length||!n.includes(t))throw TypeError(`Browser WIT runtime assets are invalid`);return n}function l(e,t){if(!n(e)||Object.keys(e).sort().join(`\0`)!==[...t].sort().join(`\0`))throw TypeError(`Browser WIT runtime assetDigests are invalid`);let r={};for(let n of t){let t=e[n];if(!d(t))throw TypeError(`Browser WIT runtime assetDigests are invalid`);r[n]=t}return r}function u(e){if(!n(e)||!i(e.jco)||!i(e.componentizeJs)||!i(e.esbuild)||e.quickjsWasi!==void 0&&!i(e.quickjsWasi))throw TypeError(`Browser WIT runtime toolchain is invalid`);let t={jco:e.jco,componentizeJs:e.componentizeJs,esbuild:e.esbuild};return e.quickjsWasi===void 0?t:{...t,quickjsWasi:e.quickjsWasi}}function d(e){return i(e)&&a.test(e)}async function f(e,t=fetch){let n=new URL(`${e.replace(/\/$/u,``)}/manifest.json`,globalThis.document===void 0?`https://example.invalid/`:document.baseURI);try{return(await t(n,{credentials:`same-origin`})).ok}catch{return!1}}async function p(e,t=`standalone`){let n=new URL(`${e.assetBaseUrl.replace(/\/$/u,``)}/manifest.json`,document.baseURI),r=await fetch(n,{credentials:`same-origin`,redirect:`error`,signal:AbortSignal.timeout(3e4)});if(!r.ok)throw Error(`Browser WIT runtime manifest unavailable (${r.status})`);let i=s(await r.json());if(e.expectedSourceDigest!==void 0&&i.sourceDigest!==e.expectedSourceDigest)throw Error(`Browser trial source changed`);let a=i.assets.filter(e=>e.endsWith(`.wasm`)),o=v(i.entryModule,i,n),c=Promise.all(a.map(async e=>({name:e,bytes:await v(e,i,n)})));async function l(){try{return(await c).map(({name:e,bytes:t})=>({name:e,blob:new Blob([t],{type:`application/wasm`})}))}catch(e){return e instanceof Error?e:Error(String(e))}}let u=t===`frame`?l():void 0,[d,f]=await Promise.all([o,u?null:c]),p=m({...e,entryModuleSource:new TextDecoder().decode(d),wasmAssets:f?.map(({name:e,bytes:t})=>({name:e,base64:_(t)}))??null,manifest:i}),h=URL.createObjectURL(new Blob([p],{type:`text/html`}));return{url:h,frameAssets:u,evidence:{componentModel:!0,componentDigest:i.componentDigest,witWorld:i.witWorld,toolchain:i.toolchain},revoke:()=>URL.revokeObjectURL(h)}}function m(e){let t=h({exampleId:e.exampleId,title:e.title,ui:e.ui,stationId:e.stationId,targetLabel:e.targetLabel,runtime:e.runtime,restored:e.restored,componentDigest:e.manifest.componentDigest,entryModuleSource:e.entryModuleSource,wasmAssets:e.wasmAssets});return`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>${g(e.title)} · ${g(e.targetLabel)}</title>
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
      <div>${g(e.targetLabel)} · <span id="status">Starting…</span></div>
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
</html>`}function h(e){return JSON.stringify(e).replaceAll(`<`,`\\u003c`)}function g(e){return e.replaceAll(`&`,`&amp;`).replaceAll(`<`,`&lt;`).replaceAll(`>`,`&gt;`).replaceAll(`"`,`&quot;`)}function _(e){if(e.toBase64)return e.toBase64();let t=[];for(let n=0;n<e.length;n+=32768)t.push(String.fromCharCode(...e.subarray(n,n+32768)));return btoa(t.join(``))}async function v(e,t,n){let r=await fetch(new URL(e,n),{redirect:`error`,signal:AbortSignal.timeout(6e4),credentials:`same-origin`});if(!r.ok)throw Error(`Browser WIT asset ${e} unavailable (${r.status})`);let i=new Uint8Array(await r.arrayBuffer());if(`sha256:${y(new Uint8Array(await crypto.subtle.digest(`SHA-256`,i)))}`!==t.assetDigests[e])throw Error(`Browser WIT asset digest mismatch: ${e}`);return i}function y(e){return[...e].map(e=>e.toString(16).padStart(2,`0`)).join(``)}function b(e,t,n){return new Promise((r,i)=>{let a,o=!1,s=!n.frameAssets;function c(){a=window.setTimeout(()=>u(Error(`station bootstrap timed out: ${t}`)),2e4)}n.frameAssets?n.frameAssets.then(e=>{o||(e instanceof Error?u(e):c())}):c();let l=r=>{if(r.source!==e.contentWindow||r.data?.source!==`hobo-browser-station`||r.data?.stationId!==t)return;let i=r.ports[0];r.data.status===`assets`&&n.frameAssets&&i?n.frameAssets.then(e=>{try{o||s||e instanceof Error||(i.postMessage(e),s=!0)}catch(e){u(e instanceof Error?e:Error(String(e)))}finally{i.close()}}):u(r.data.status===`ready`&&s?void 0:Error(r.data.message??`station failed: ${t}`))};function u(e){o=!0,window.clearTimeout(a),window.removeEventListener(`message`,l),e?i(e):r()}window.addEventListener(`message`,l),e.src=n.url})}var x=[`GET`,`POST`,`PATCH`,`DELETE`],S=[`health`,`read`,`increment`,`reset`,`list`,`create`,`delete`,`toggle`,`enqueue`,`drain`,`greet`,`signup`,`login`,`logout`,`me`,`listProducts`,`checkout`,`listOrders`,`adminListUsers`];function C(e){if(!r(e))throw TypeError(`Examples catalog must be an array`);return e.map((e,t)=>w(e,`catalog[${t}]`))}function w(e,t){let n=j(e,t),r=R(n.ui,`${t}.ui`,[`counter`,`hello`,`notes`,`todos`,`queue`,`saas`]),i=D(n.topology,`${t}.topology`),a=new Set(i.yards.map(({id:e})=>e));if(i.homeStation.registeredYardIds.some(e=>!a.has(e))||i.junction.yardIds.some(e=>!a.has(e))||i.allowedYardIds?.some(e=>!i.junction.yardIds.includes(e)))throw TypeError(`${t}.topology references an unknown Yard`);let o=n.deployKind===void 0?`browser-wit`:R(n.deployKind,`${t}.deployKind`,[`browser-wit`,`local-bridge`]);return{id:M(n.id,`${t}.id`),title:M(n.title,`${t}.title`),blurb:M(n.blurb,`${t}.blurb`),tags:P(n.tags,`${t}.tags`),needs:P(n.needs,`${t}.needs`),ui:r,deployKind:o,entry:M(n.entry,`${t}.entry`),sourcePath:M(n.sourcePath,`${t}.sourcePath`),source:M(n.source,`${t}.source`),handlersSource:n.handlersSource===void 0?``:N(n.handlersSource,`${t}.handlersSource`),bindleContainers:E(n.bindleContainers,`${t}.bindleContainers`),bindleWebApp:T(n.bindleWebApp,`${t}.bindleWebApp`),appPolicy:k(n.appPolicy,`${t}.appPolicy`),deploymentPolicy:k(n.deploymentPolicy,`${t}.deploymentPolicy`),topology:i,runtime:O(n.runtime,`${t}.runtime`)}}function T(e,t){if(e==null)return null;let n=j(e,t);return{framework:M(n.framework,`${t}.framework`),root:M(n.root,`${t}.root`)}}function E(e,t){if(e===void 0)return[];if(!r(e))throw TypeError(`${t} must be an array`);return e.map((e,n)=>{let r=j(e,`${t}[${n}]`);return{name:M(r.name,`${t}[${n}].name`),image:M(r.image,`${t}[${n}].image`)}})}function D(e,t){let n=j(e,t),i=j(n.homeStation,`${t}.homeStation`),a=j(n.junction,`${t}.junction`);if(!r(n.yards)||n.yards.length===0)throw TypeError(`${t}.yards must be a non-empty array`);let o=n.yards.map((e,n)=>{let r=j(e,`${t}.yards[${n}]`),i={id:M(r.id,`${t}.yards[${n}].id`),targetId:M(r.targetId,`${t}.yards[${n}].targetId`),providerId:M(r.providerId,`${t}.yards[${n}].providerId`),campId:M(r.campId,`${t}.yards[${n}].campId`)};return r.moduleSpecifier===void 0?i:{...i,moduleSpecifier:M(r.moduleSpecifier,`${t}.yards[${n}].moduleSpecifier`)}});if(new Set(o.map(({id:e})=>e)).size!==o.length)throw TypeError(`${t}.yards must have unique ids`);return{homeStation:{id:M(i.id,`${t}.homeStation.id`),registeredYardIds:P(i.registeredYardIds,`${t}.homeStation.registeredYardIds`)},yards:o,junction:{id:M(a.id,`${t}.junction.id`),yardIds:P(a.yardIds,`${t}.junction.yardIds`)},allowedYardIds:n.allowedYardIds===null?null:P(n.allowedYardIds,`${t}.allowedYardIds`)}}function O(e,t){let n=j(e,t);if(n.schemaVersion!==`hobo.try-runtime/v1`)throw TypeError(`${t}.schemaVersion is invalid`);let i=j(n.resources,`${t}.resources`),a=Object.fromEntries(Object.entries(i).map(([e,n])=>{let r=j(n,`${t}.resources.${e}`);return[e,{kind:R(r.kind,`${t}.resources.${e}.kind`,[`kv`,`queue`]),initial:r.initial??null}]}));if(!r(n.routes)||n.routes.length===0)throw TypeError(`${t}.routes must be a non-empty array`);return{schemaVersion:`hobo.try-runtime/v1`,resources:a,routes:n.routes.map((e,n)=>{let r=j(e,`${t}.routes[${n}]`),i=r.resource===void 0?void 0:M(r.resource,`${t}.routes[${n}].resource`);if(i!==void 0&&!(i in a))throw TypeError(`${t}.routes[${n}] references an unknown resource`);let o={method:R(r.method,`${t}.routes[${n}].method`,x),path:M(r.path,`${t}.routes[${n}].path`),action:R(r.action,`${t}.routes[${n}].action`,S)};return i!==void 0&&(o.resource=i),r.key!==void 0&&(o.key=M(r.key,`${t}.routes[${n}].key`)),o})}}function k(e,t){let n=j(e,t),r={};return n.preferLocal!==void 0&&(r.preferLocal=F(n.preferLocal,`${t}.preferLocal`)),n.routing!==void 0&&(r.routing=R(n.routing,`${t}.routing`,[`local-first`,`latency-first`,`cost-first`])),n.redundancy!==void 0&&(r.redundancy=R(n.redundancy,`${t}.redundancy`,[`none`,`active-passive`,`active-active`,`mirror`])),n.maxReplicas!==void 0&&(r.maxReplicas=L(n.maxReplicas,`${t}.maxReplicas`,0)),n.maxConcurrent!==void 0&&(r.maxConcurrent=L(n.maxConcurrent,`${t}.maxConcurrent`,1)),n.monthlySpendCapUsd!==void 0&&(r.monthlySpendCapUsd=I(n.monthlySpendCapUsd,`${t}.monthlySpendCapUsd`)),n.resourcePool!==void 0&&(r.resourcePool=P(n.resourcePool,`${t}.resourcePool`).map(e=>R(e,`${t}.resourcePool`,[`local`,`anonymous-remote`,`paid-remote`]))),r}function A(e,t){if(e===void 0)throw TypeError(`${t} is required`);return e}function j(e,t){let r=A(e,t);if(!n(r))throw TypeError(`${t} must be an object`);return r}function M(e,t){let n=A(e,t);if(!i(n)||n.length===0)throw TypeError(`${t} must be a non-empty string`);return n}function N(e,t){let n=A(e,t);if(!i(n))throw TypeError(`${t} must be a string`);return n}function P(e,t){let n=A(e,t);if(!r(n))throw TypeError(`${t} must be a string array`);let a=[];for(let e of n){if(!i(e))throw TypeError(`${t} must be a string array`);a.push(e)}return[...new Set(a)]}function F(e,n){let r=A(e,n);if(!t(r))throw TypeError(`${n} must be boolean`);return r}function I(t,n){let r=A(t,n);if(!e(r)||!Number.isFinite(r)||r<0)throw TypeError(`${n} must be a non-negative number`);return r}function L(e,t,n){let r=I(e,t);if(!Number.isInteger(r)||r<n)throw TypeError(`${t} must be an integer >= ${n}`);return r}function R(e,t,n){let r=A(e,t);if(!i(r))throw TypeError(`${t} is invalid`);for(let e of n)if(e===r)return e;throw TypeError(`${t} is invalid`)}export{b as i,f as n,p as r,C as t};