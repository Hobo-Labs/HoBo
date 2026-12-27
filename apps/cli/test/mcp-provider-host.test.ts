import {expect,it,vi} from "vitest";
import {withProviderHost,selectProviders,type ProviderOffer,type ProviderTarget} from "../src/mcp-provider-host.js";

const target:ProviderTarget={provider:"vercel",project:"hobo-ci",repository:"Hobo-Labs/HoBo",environment:"production",operation:"check"};
const identity={...target,team:"team_example",projectId:"prj_example",account:"owner",revision:"grant1"};
const offer=():ProviderOffer=>({kind:"github",name:"git",source:"mcp",probe:vi.fn(async()=>identity),bind:vi.fn(async()=>({kind:"github" as const,check:async()=>true}))});
function scenario(items:ProviderOffer[],answers:string[],scope=target){
const request=vi.fn(async()=>({action:"accept",content:{choice:answers.shift()??""}}));
return withProviderHost({projectDir:process.cwd(),discover:async()=>items},request,undefined,()=>selectProviders(process.cwd(),scope));
}
it("uses native setup without discovery or for an unregistered provider",async()=>{
expect(await selectProviders(process.cwd(),target)).toEqual({});
expect(await scenario([],[])).toEqual({});
});
it("does not inspect a candidate until selected",async()=>{
const item=offer();
expect(await scenario([item],["native"])).toEqual({});
expect(item.probe).not.toHaveBeenCalled();
});
it("requires permission to use a verified account",async()=>{
const item=offer();
expect(await scenario([item],["git","no"])).toMatchObject({code:"HOBO_PROVIDER_DECLINED"});
expect(item.bind).not.toHaveBeenCalled();
});
it("rejects target drift and never discloses errors",async()=>{
for(const probe of [async()=>({...identity,repository:"other/repo"}),async()=>{throw Error("secret")}]){
const item={...offer(),probe};
const result=await scenario([item],["git","allow"]);
expect(result).toHaveProperty("code");
expect(JSON.stringify(result)).not.toContain("secret");
expect(item.bind).not.toHaveBeenCalled();
}
});
it("checks an approved GitHub capability without requiring a hosting connector",async()=>{
const item=offer();
expect(await scenario([item],["git","allow"])).toHaveProperty("github");
expect(item.bind).toHaveBeenCalledOnce();
});
