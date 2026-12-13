import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createTelegramIssueWorkflow } from '../../src/domain/telegram-issue-workflow.js';

function fixture({owner='5',published=true,reporterIds=[],canPublish=true}:{owner?:string;published?:boolean;reporterIds?:string[];canPublish?:boolean}={}){
  const sent:Array<Record<string,unknown>>=[],acks:Array<string>=[],posts:Array<Record<string,unknown>>=[];
  let t=1000,repo='dutchiono/TinyFrens';
  const chat={id:-123,type:'supergroup'};
  const workflow=createTelegramIssueWorkflow({
    now:()=>t,ownerId:owner,reporterIds,repo:()=>repo,canPublish:()=>canPublish,
    useContext:where=>where.chatId===-123&&where.threadId===42,
    async publish(data){posts.push(data);return published?77:undefined;},
  });
  type Callback={callback_data:string};
  function button(which:number){
    const payload=sent.findLast(message=>Boolean(message.reply_markup));
    return (payload?.reply_markup as {inline_keyboard:Callback[][]}).inline_keyboard[0][which].callback_data;
  }
  const io={
    async send(scope:Record<string,unknown>,payload:Record<string,unknown>){
      sent.push({...scope,...payload});return sent.length+80;
    },
    async ack(_id:string,text:string){acks.push(text);},
  };
  const base={chat,message_id:3,message_thread_id:42,from:{id:5}};
  const report=(text:string,override:Record<string,unknown>={})=>workflow.draft({...base,text,...override},io);
  const tap=(data:string,extra:Record<string,unknown>={},senderId=5,previewId=81)=>workflow.callback({
    id:'test-query',data,from:{id:senderId},
    message:{chat,message_thread_id:42,message_id:previewId,...extra},
  },io);
  return {sent,acks,posts,report,tap,button,base,remember:workflow.remember,setTime:(n:number)=>{t=n;},setRepo:(r:string)=>{repo=r;}};
}

test('default is exact preview and scoped one-shot posting, not history or AI',async()=>{
  const a=fixture();
  await a.report('/issue selected explicit detail',{
    reply_to_message:{...a.base,message_id:2,text:'one selected reply user@example.com'},
    external_reply:{message_text:'do not copy'},
  });
  const visible=String(a.sent[0].text);
  assert.match(visible,/selected explicit detail/);
  assert.match(visible,/single-use|requester can post/);
  assert.match(visible,/one selected reply \[redacted email\]/);
  assert.doesNotMatch(visible,/user@example\.com|do not copy|chat \x60-123/);
  assert.deepEqual(a.posts,[]);
  await a.tap(a.button(0),{message_thread_id:43});
  await a.tap(a.button(0),{},99);
  await a.tap(a.button(0),{},5,999);
  assert.equal(a.posts.length,0);
  const data=a.button(0);
  await Promise.all([a.tap(data),a.tap(data)]);
  assert.equal(a.posts.length,1);
  assert.equal(a.posts[0].repo,'dutchiono/TinyFrens');
  assert.ok(visible.endsWith(String(a.posts[0].body)));
  assert.match(String(a.sent.at(-1)?.text),/https:\/\/github\.com\/dutchiono\/TinyFrens\/issues\/77/);
  assert.equal(a.sent.at(-1)?.threadId,42);
});
test('bare and batch-history commands explain the safer flow; mixed topics only use explicit text',async()=>{
  const a=fixture();
  for(const text of ['/issue','/issue recent','/issue last 25'])await a.report(text);
  assert.ok(a.sent.every(message=>!message.reply_markup));
  assert.equal(a.posts.length,0);
  await a.report('/issue explicitly selected',{reply_to_message:{...a.base,message_thread_id:43,text:'other topic secret'}});
  assert.match(String(a.sent.at(-1)?.text),/explicitly selected/);
  assert.doesNotMatch(String(a.sent.at(-1)?.text),/other topic secret/);
});
test('wrong owner, anonymous sender and other bot suffix do not draft',async()=>{
  const a=fixture();
  await a.report('/issue someone else',{from:{id:6}});
  await a.report('/issue anonymous',{sender_chat:{id:-123}});
  await a.report('/issue@otherbot not for Fren');
  assert.equal(a.sent.length,2);
  assert.ok(a.sent.every(message=>!message.reply_markup));
  assert.equal(a.posts.length,0);
});
test('explicit reporter can file without granting others approval over their draft',async()=>{
  const a=fixture({reporterIds:['12']});
  await a.report('/issue Inventory is blank',{from:{id:12}});
  await a.tap(a.button(0),{},5);
  assert.equal(a.posts.length,0);
  await a.tap(a.button(0),{},12);
  assert.equal(a.posts.length,1);
});
test('missing GitHub credentials allow a preview without exposing a Post button',async()=>{
  const a=fixture({canPublish:false});
  await a.report('/issue Cabin inventory is blank');
  assert.match(String(a.sent[0].text),/Preview only: GitHub posting is not connected/);
  assert.match(String(a.sent[0].text),/Cabin inventory is blank/);
  assert.equal(a.sent[0].reply_markup,undefined);
  assert.deepEqual(a.posts,[]);
});
test('discard, expiry, destination change and deduplicated source prevent accidental submission',async()=>{
  for(const mode of ['discard','expire','destination']){
    const a=fixture();
    await a.report('/issue preview this');
    await a.report('/issue preview this');
    assert.equal(a.sent.length,1);
    if(mode==='expire')a.setTime(1601);
    if(mode==='destination')a.setRepo('dutchiono/other');
    await a.tap(a.button(mode==='discard'?1:0));
    assert.equal(a.posts.length,0);
  }
});
test('ambiguous GitHub result is consumed and never posted twice',async()=>{
  const a=fixture({published:false});
  await a.report('/issue data');
  await a.tap(a.button(0));
  assert.match(String(a.sent.at(-1)?.text),/Check .* before trying again/);
  await a.tap(a.button(0));
  assert.equal(a.posts.length,1);
});

test('recent context is opt-in, same topic, local, grounded, time- and byte-limited, not last 25',async()=>{
  const a=fixture();
  a.remember({...a.base,message_id:10,message_thread_id:43,text:'other topic broken: no way in'});
  a.remember({...a.base,message_id:11,text:'After tapping inventory, the vault fails to open'});
  a.remember({...a.base,message_id:12,text:'Vault should show items'});
  a.remember({...a.base,message_id:13,text:'Tap inventory and open vault'});
  for(let i=0;i<35;i++)a.remember({...a.base,message_id:20+i,from:{id:9},text:'okay '+i});
  await a.report('/issue');
  assert.deepEqual(a.posts,[]);
  const shown=String(a.sent[0].text);
  assert.match(shown,/possible evidence locally from this topic/i);
  assert.match(shown,/vault fails to open/);
  assert.match(shown,/Reproduction clue[\s\S]*Tap inventory and open vault/);
  assert.match(shown,/Expected behavior[\s\S]*Vault should show items/);
  assert.doesNotMatch(shown,/other topic broken|okay 34/);
  await a.tap(a.button(0));
  assert.equal(a.posts.length,1);
  const expired=fixture();
  expired.remember({...expired.base,message_id:10,text:'The application is stuck on reload'});
  expired.setTime(3701);
  await expired.report('/issue recent');
  assert.match(String(expired.sent[0].text),/couldn’t identify an issue/);
  assert.equal(expired.sent[0].reply_markup,undefined);
});

test('a later casual burst does not erase the earlier incident; expired queued events stay excluded',async()=>{
  const a=fixture();
  a.setTime(5000);
  a.remember({...a.base,message_id:99,date:1020,text:'Old report from before cutoff: entire screen failed'});
  a.remember({...a.base,message_id:100,date:4980,text:'Cabin inventory is blank after reopening'});
  a.remember({...a.base,message_id:101,date:4982,text:'Inventory should show the saved cabins'});
  a.setTime(5700);
  a.remember({...a.base,message_id:102,date:5700,text:'Good evening everybody'});
  await a.report('/issue recent');
  const visible=String(a.sent[0].text);
  assert.match(visible,/Cabin inventory is blank/);
  assert.match(visible,/Expected behavior[\s\S]*Inventory should show/);
  assert.doesNotMatch(visible,/Good evening|Old report/);
  assert.equal(a.posts.length,0);
});
