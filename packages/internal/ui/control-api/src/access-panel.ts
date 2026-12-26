export const accessPanel = `
<section id="access" aria-labelledby="access-heading" hidden>
<h2 id="access-heading"></h2>
<p id="access-help"></p>
<div class="row"><button id="access-offer">Get sign-in value</button><button class="primary" id="access-show" hidden>Show it once</button><button class="primary" id="access-copy" hidden>Copy</button><button id="access-hide" hidden>Hide it</button></div>
<pre id="access-value" tabindex="0" aria-label="Sign-in value" translate="no" hidden></pre>
</section>
`;

export const accessStyle = `
#access{margin-top:1.6rem;border-top:2px solid;padding-top:1.3rem}
#access-help{max-width:44rem}
`;

export const accessClient = `
const shownMs=60000
let accessName, accessOffer, accessTimer, accessEnd
const accessing=(body,done)=>send(body,done,"/v1/operations/access")
function resetAccess(help){
 clearTimeout(accessTimer)
 accessOffer=accessEnd=undefined
 text("access-value","")
 for(const id of ["access-show","access-copy","access-hide","access-value"])get(id).hidden=true
 get("access-offer").hidden=false
 text("access-help",help||"Get the value that "+accessName+" asks for when you sign in on this or another device. HoBo shows it once.")
}
function endAccess(afterMs,help){
 const at=Date.now()+afterMs
 accessEnd=()=>{
  if(Date.now()<at)return
  resetAccess(help)
  message(help)
 }
 accessTimer=setTimeout(()=>accessEnd?.(),afterMs)
}
document.addEventListener("visibilitychange",()=>accessEnd?.())
function clearAccess(){
 resetAccess()
 get("access").hidden=true
}
function renderAccess(a,offered){
 accessName=a?.name
 clearAccess()
 text("access-heading","Sign in to "+accessName)
 get("access").hidden=!offered||get("open").hidden
}
click("access-offer",async()=>{
 resetAccess()
 await accessing({intent:"offer"},r=>{
  accessOffer=r.handoffId
  get("access-offer").hidden=true
  get("access-show").hidden=false
  text("access-help","Show it within "+Math.floor(r.validForMs/1000)+" seconds. Paste it only into the sign-in form at "+r.origin+". Check that nobody else can see your screen.")
  message("Sign-in value ready. It is not shown yet.")
  endAccess(r.validForMs,"The sign-in value was not shown in time. Get a new one.")
 })
 if(!get("access-show").hidden)get("access-show").focus({preventScroll:true})
})
click("access-show",async()=>{
 const handoffId=accessOffer
 resetAccess()
 await accessing({intent:"redeem",handoffId},r=>{
  text("access-value",r.value)
  get("access-offer").hidden=true
  for(const id of ["access-copy","access-hide","access-value"])get(id).hidden=false
  text("access-help","Copy it, open "+accessName+" and paste it into the sign-in form at "+r.origin+". This page hides it after one minute.")
  message("Sign-in value shown. It cannot be shown again.")
  endAccess(shownMs,"HoBo hid the sign-in value. Get a new one if you still need it.")
 })
 get(get("access-value").hidden?"access-offer":"access-copy").focus({preventScroll:true})
})
click("access-copy",async()=>{
 try{
  await navigator.clipboard.writeText(get("access-value").textContent)
  message("Copied. Clear your clipboard after you sign in.")
 }catch{
  getSelection().selectAllChildren(get("access-value"))
  message("Your browser did not allow copying. Copy the selected value yourself.",true)
 }
})
click("access-hide",()=>{
 resetAccess()
 message("Sign-in value hidden.")
 get("access-offer").focus({preventScroll:true})
})
addEventListener("pagehide",()=>resetAccess())
`;
