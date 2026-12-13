#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const canonical='https://tinyfrens.miono.live';
const previous={id:'1'.repeat(32),token:'a'.repeat(48),code:'ABCD2345'};
const replacement={id:'2'.repeat(32),token:'b'.repeat(48),code:'ABCD6789'};

function session(source,endpoint){
 const device='tinyfrens-device:'+endpoint,archive='tinyfrens-previous-device:'+endpoint;
 const localKey='synthetic-local-fren',localSave='{"name":"Fixture Fren","care":7}';
 const storage=new Map([[device,JSON.stringify(previous)],[localKey,localSave]]);
 const writes=[],elements=new Map(),buttons=[],sockets=[],requests=[],confirmations=[];
 let confirm=false,accepted=false;
 function node(){return {hidden:false,disabled:false,append(){},after(){},remove(){},replaceChildren(){},closest(){return node();},querySelector(){return node();},querySelectorAll(){return [];}};}
 function element(id){if(!elements.has(id))elements.set(id,node());return elements.get(id);}
 class Socket{
  constructor(url){assert.equal(url,endpoint.replace('https:','wss:')+'/ws');sockets.push(this);}
  send(raw){this.last=JSON.parse(raw);}
  close(){}
 }
 const context=vm.createContext({
  document:{createElement(tag){const value=node();if(tag==='button')buttons.push(value);return value;},addEventListener(){}},
  window:{TINYFRENS_SERVER:endpoint,TinyFrensVisits:{end(){}},addEventListener(){},dispatchEvent(){},confirm(text){confirmations.push(text);return confirm;}},
  localStorage:{getItem(key){return storage.get(key)??null;},setItem(key,value){writes.push(key);storage.set(key,value);},removeItem(key){writes.push(key);storage.delete(key);}},
  WebSocket:Socket,URL,AbortSignal:{timeout(){return undefined;}},Event:class{},setTimeout(){return 1;},clearTimeout(){},
  $:element,native:false,read:()=>JSON.parse(localSave),cleanName:value=>value,
  fetch(url,request){
   assert.equal(url,canonical+'/api/register');
   assert.equal(request.method,'POST');
   assert.equal(JSON.parse(request.body).pet.name,'Fixture Fren');
   requests.push(url);
   return Promise.resolve({ok:accepted,json:async()=>replacement});
  },
 });
 vm.runInContext(source,context,{filename:'web/friends.js',timeout:1000});
 assert.equal(sockets.length,1,'stored identity must authenticate without registering again');
 sockets[0].onopen();
 assert.deepEqual(sockets[0].last,{type:'auth',token:previous.token});
 assert.equal(requests.length,0);
 const reset=()=>buttons.find(value=>value.textContent==='Create new online profile');
 return {device,archive,localKey,localSave,storage,writes,sockets,requests,confirmations,reset,
  expire:code=>sockets[0].onclose({code}),consent:value=>{confirm=value;},succeed:()=>{accepted=true;}};
}

async function enforce(source){
 const current=session(source,canonical);
 assert(current.reset().hidden,'recovery must stay hidden before expiry');
 current.expire(4003);
 const reset=current.reset();
 assert(!reset.hidden,'expired official profile must expose recovery');
 await reset.onclick();
 assert.match(current.confirmations[0],/local fren and care progress stay/);
 assert.equal(current.requests.length,0,'declining recovery must not register');
 assert.equal(current.storage.get(current.device),JSON.stringify(previous));

 current.consent(true);
 await reset.onclick();
 assert.equal(current.requests.length,1);
 assert.equal(current.storage.get(current.device),JSON.stringify(previous),'failed registration replaced the old profile');
 assert.equal(current.storage.get(current.archive),undefined);
 assert.equal(reset.disabled,false);

 current.succeed();
 await reset.onclick();
 assert.equal(current.storage.get(current.device),JSON.stringify(replacement));
 assert.equal(current.storage.get(current.archive),JSON.stringify(previous));
 assert.equal(current.storage.get(current.localKey),current.localSave);
 assert(!current.writes.includes(current.localKey),'recovery changed local care progress');
 assert.equal(current.sockets.length,2);
 current.sockets[1].onopen();
 assert.deepEqual(current.sockets[1].last,{type:'auth',token:replacement.token});

 const custom=session(source,'https://isolated-custom.invalid');
 custom.expire(4003);
 assert(custom.reset().hidden,'official recovery must not reset a custom relay profile');
 const disconnected=session(source,canonical);
 disconnected.expire(1006);
 assert(disconnected.reset().hidden,'ordinary network loss must not expose profile reset');
}

try{
 const target=process.argv[2]||new URL('../web/friends.js',import.meta.url);
 await enforce(readFileSync(target,'utf8'));
 console.log('Friends profile recovery checks passed: consent, failed registration, archive, reconnect, and exclusions');
}catch(error){
 console.error('Friends profile recovery rejected: '+error.message);
 process.exitCode=1;
}
