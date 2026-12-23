export const applicationSummary = `
<dl id="checks" class="facts"></dl>
<ul id="faults"></ul>
`;

export const applicationPanel = `
<section id="upkeep" aria-labelledby="upkeep-heading" hidden>
<div class="grid">
<section><h2 id="upkeep-heading">Costs while stopped</h2><p><small>Pausing stops the services. These charges can continue until you remove the resource.</small></p><dl id="charges"></dl></section>
<section id="recovery" hidden><h2>Recovery guides</h2><ul id="guides"></ul></section>
</div>
</section>
<details id="advanced" hidden>
<summary>Advanced</summary>
<div class="overview">
<section><h3>Service map</h3><ul id="map"></ul></section>
<section><h3>Host</h3><dl id="host"></dl></section>
<section><h3>Recent events</h3><p>Message text is masked. Only reason codes are shown.</p><ol id="logs"></ol></section>
</div>
</details>
`;

export const applicationClient = `
let expiry
const states={starting:"Starting","ready-for-sign-in":"Ready for sign-in","model-needed":"Model needed",running:"Running",degraded:"Degraded",stopped:"Stopped",unknown:"Unknown"}
const checks={
 install:{starting:"Starting",complete:"Complete",failed:"Failed",stopped:"Stopped"},
 reachability:{reachable:"Reachable","unexpected-response":"Unexpected response",unreachable:"Unreachable"},
 ownerAccess:{confirmed:"Signed in","not-applicable":"Not used"},
 model:{needed:"Needed","owner-confirmed":"Confirmed by owner","not-applicable":"Not used"},
 tls:{valid:"Valid",failed:"Failed","loopback-only":"Local connection only"},
 update:{current:"Up to date",available:"Update available"}
}
const known=(name,a)=>checks[name][a?.[name]]||"Unknown"
const moment=ms=>ms===undefined?"Unknown":local(ms)
const capacity=c=>c?c.usedMiB+" of "+c.totalMiB+" MiB used":"Unknown"
function rows(id,items,render){
 get(id).replaceChildren(...items.map(item=>{
  const row=document.createElement("li")
  row.append(...render(item))
  return row
 }))
}
function line(tag,content){
 const part=document.createElement(tag)
 part.textContent=content
 return part
}
function link(label,url){
 const anchor=line("a",label)
 anchor.href=url
 anchor.target="_blank"
 anchor.rel="noopener noreferrer"
 return anchor
}
function clearApplication(){
 clearTimeout(expiry)
 for(const id of ["checks","faults","charges","guides","map","host","logs"])text(id,"")
 for(const id of ["open","upkeep","recovery","advanced"])get(id).hidden=true
 get("open").removeAttribute("href")
}
function headline(label,next){
 text("health",label)
 text("next",next)
 get("health").className=["Running","Ready for sign-in"].includes(label)?"good":"warn"
}
const causes={"disk-full":"volume-full","tls-failed":"certificate-expired","service-unhealthy":"health-failed","install-failed":"health-failed"}
const loopback=host=>["127.0.0.1","localhost","[::1]"].includes(host)
const blocked=action=>!action||can(action)?"":["resume","retry"].includes(action)?"This host cannot "+action+" it. Start it again with the command that deployed it.":"This host cannot make the change it needs. Use its recovery guide or the tools that deployed it."
function renderApplication(a,current,confirmable){
 if(a===undefined)return
 if(a&&!a.stale&&fact.condition==="stopped"&&a.state!=="stopped")a={...a,install:"stopped",reachability:"unknown",state:"stopped",next:"",open:null,faults:a.faults.filter(f=>["disk-full","tls-failed"].includes(f.reason))}
 const needs=a?.state==="stopped"?["stopped"]:(a?.faults||[]).map(f=>causes[f.reason]).filter(Boolean)
 const elsewhere=a?.open&&loopback(new URL(a.open).hostname)&&!loopback(location.hostname)
 const confirm=confirmable&&current&&fact.condition==="healthy"&&a?.model==="unknown"&&!!a.open
 get("confirm").hidden=!confirm
 const outdated=()=>{
  get("confirm").hidden=true
  get("open").hidden=true
  get("open").removeAttribute("href")
  headline("Observation out of date","Refresh status to check again. Refreshing never restarts anything.")
 }
 if(current&&(fact.condition==="healthy"||needs.includes(fact.condition)||fact.condition==="unknown"&&["starting","unknown"].includes(a?.state))){
  const cause=a?.faults.find(f=>causes[f.reason]===fact.condition)
  const next=[(["stopped","health-failed"].includes(fact.condition)?blocked(actions[fact.condition]):"")||(cause?.action||a?.next||(a?get("next").textContent:"No check of this application is available. Check that its host is connected, then refresh."))]
  if(fact.condition==="healthy"&&needs.length)next.push("The deployment check does not show this yet. Diagnose again before planning a change.")
  if(confirm)next.push("When it replies, confirm that here.")
  if(elsewhere)next.push("Open "+a.open+" on the computer that runs it.")
  headline(states[a?.state]||states.unknown,next.join(" "))
 }
 show("checks",[["Installation",known("install",a)],["Address",known("reachability",a)],["Owner access",known("ownerAccess",a)],["Model",known("model",a)],["Last healthy",moment(a?.lastHealthyAtMs)]])
 if(a?.stale)get("checks").append(line("dt","Checked"),line("dd",local(a.observedAtMs)+" · out of date"))
 rows("faults",a?.faults||[],f=>[line("strong",f.action),line("small","Reference "+f.correlationId+" · "+f.reason+(f.service?" · "+f.service:""))])
 show("charges",(a?.stoppedCharges||[{item:"Host and storage"}]).map(c=>[c.item,c.monthlyMicros===undefined?"Unknown. Check with the provider.":c.currency+" "+money(c.monthlyMicros).replace(/([.][0-9]{2}[0-9]*?)0*$/,"$1")+" a month"]))
 rows("guides",a?.guides||[],g=>[link(g.label,g.url)])
 rows("map",a?.services||[],s=>[line("strong",s.name),line("p",s.state+(s.dependsOn.length?" · uses "+s.dependsOn.join(", "):""))])
 show("host",[["CPU",a?.cpuPercent===undefined?"Unknown":a.cpuPercent+"%"],["Memory",capacity(a?.memory)],["Disk",capacity(a?.disk)],["TLS",known("tls",a)],["Update",known("update",a)],["Verified backup",moment(a?.backupVerifiedAtMs)]])
 rows("logs",a?.logs||[],l=>[line("strong",l.service+" · "+l.level),line("p",l.code+" · "+local(l.atMs))])
 get("upkeep").hidden=get("advanced").hidden=false
 get("recovery").hidden=!a?.guides.length
 if(a?.open&&!elsewhere&&current&&fact.condition!=="certificate-expired"){
  get("open").href=a.open
  text("open","Open my "+a.name)
  get("open").hidden=false
 }
 if(current&&a&&!a.stale)expiry=setTimeout(outdated,a.remainingMs)
}
`;
