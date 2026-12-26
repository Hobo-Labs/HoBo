export const installationPanel = `
<section id="installation" aria-labelledby="installation-heading" hidden>
<h2 id="installation-heading"></h2>
<ul id="install-terms"></ul>
<p id="install-charges"></p>
<div class="row"><button class="primary" id="install"></button></div>
<ol id="install-steps"></ol>
</section>
`;

export const installationStyle = `
#installation{margin-top:1.6rem;border-top:2px solid;padding-top:1.3rem}
#install-charges{background:var(--cream);padding:.75rem 1rem}
#install-steps{padding-left:1.5rem;max-width:44rem}
#install-steps li{padding:.45rem 0}
#install-steps span{color:var(--mute)}
#install-steps [aria-current]{font-weight:600}
#install-steps .good span{color:var(--go)}
#install-steps .warn span{color:var(--spark)}
`;

export const installationClient = `
const requested="hobo-operations-app"
const chosen=new URLSearchParams(location.search).get("app")
let wanted=chosen
function remembered(change){
 try{return change(localStorage)}catch{return null}
}
if(/^[a-z0-9][a-z0-9-]{0,63}$/.test(chosen||""))remembered(kept=>kept.setItem(requested,chosen))
else wanted=remembered(kept=>kept.getItem(requested))
function showChosen(project){
 remembered(kept=>kept.removeItem(requested))
 get("chosen").hidden=!wanted||wanted===project
 text("chosen",get("chosen").hidden?"":"You chose "+wanted+", but this page manages "+project+". Open the page of "+wanted+" to install it.")
}
if(location.search)window.history.replaceState(null,"",location.pathname+location.hash)
const installStates={ready:"Not installed",running:"Installing",interrupted:"Install stopped",failed:"Install failed"}
const installActions={ready:"Install ",interrupted:"Continue installing ",failed:"Try again to install "}
const stepStates={waiting:"Not started",current:"In progress",done:"Done",failed:"Failed"}
let polling, installing=false
function clearInstallation(){
 clearTimeout(polling)
 get("installation").hidden=true
 for(const id of ["controls","share"])get(id).hidden=false
}
function renderInstallation(i,project){
 clearTimeout(polling)
 if(!i||i.state==="installed"){
  clearInstallation()
  return false
 }
 clearServices()
 clearApplication()
 fact=undefined
 for(const id of ["controls","share","change","context","confirm","resume","retry","restart","pause","restore","cleanup","support"])get(id).hidden=true
 for(const id of ["facts","scope"])text(id,"")
 get("installation").hidden=false
 text("application",i.name)
 text("installation-heading","Install "+i.name+" on this computer")
 text("health",installStates[i.state])
 get("health").className=["failed","interrupted"].includes(i.state)?"warn":""
 text("next",i.next)
 rows("install-terms",i.terms,term=>[term])
 text("install-charges","Possible charges · "+i.charges)
 get("install").hidden=i.state==="running"
 text("install",(installActions[i.state]||"Install ")+i.name)
 rows("install-steps",i.steps,step=>[step.label+" ",line("span",stepStates[step.state])])
 i.steps.forEach((step,n)=>{
  const row=get("install-steps").children[n]
  row.className={done:"good",failed:"warn"}[step.state]||""
  if(step.state==="current")row.setAttribute("aria-current","step")
 })
 if(i.state==="running"){
  const at=i.steps.findIndex(({state})=>state==="current")
  const now=at<0?"Installing":"Step "+(at+1)+" of "+i.steps.length+" · "+i.steps[at].label
  if(get("message").textContent!==now)message(now)
  polling=setTimeout(()=>installation("progress",project),1500)
 }else message(installStates[i.state],i.state!=="ready")
 return true
}
function offerRemoval(r){
 if(r.installation.state==="running"||!r.actions?.includes("cleanup"))return
 fact=r.fact
 offered=["cleanup"]
 deployment=path(r.scope)
 for(const option of get("action").options)option.hidden=option.disabled=!can(option.value)
 get("action").value="cleanup"
 suggest()
 for(const id of ["controls","planning","cleanup"])get(id).hidden=false
}
async function installation(intent,project){
 if(installing)return
 installing=true
 const focused=document.activeElement
 try{
  const reply=await fetch("/v1/operations/install",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json",...session()},body:JSON.stringify({intent}),signal:AbortSignal.timeout(20000)})
  if(reply.status===403){
   clearReport()
   clearObservation()
   text("next","")
   return message(alerts.resource_access,true)
  }
  if(!reply.ok)throw Error()
  const seen=await reply.json()
  if(renderInstallation(seen,project)){
   if(seen.state==="failed"){
    await observe("diagnose")
    if(get("installation").hidden&&!fact)renderInstallation(seen,project)
   }
   if(focused===get("install")&&get("install").hidden){
    get("health").tabIndex=-1
    get("health").focus({preventScroll:true})
   }
   return
  }
  const waiting=focused===document.body||focused===get("health")
  if(await observe("diagnose")===409)polling=setTimeout(()=>installation("progress",project),1500)
  if(waiting&&!get("open").hidden)get("open").focus({preventScroll:true})
 }catch{
  message("HoBo did not answer. The install may still be running. Check that the HoBo command is running, then reload this page.",true)
  clearTimeout(polling)
  polling=setTimeout(()=>installation("progress",project),5000)
 }finally{installing=false}
}
click("install",()=>installation("install",installedProject))
`;
