import assert from 'node:assert/strict';
import {test} from 'node:test';
import {buildApp} from '../../src/app.js';
import {loadConfig} from '../../src/config.js';
import {createAppContext} from '../../src/context.js';
import {createDbConnection} from '../../src/db/connection.js';
import {runMigrations} from '../../src/db/migrations.js';
import type {TelegramBotApi} from '../../src/integrations/telegram-api.js';

const megaToken='github_pat_fixtureScopedOnlyForMega1234';
const ordinaryToken='fixture-tinyfrens-elsewhere';
const secret='fixture-telegram-webhook-secret';
const chat={id:-123,type:'supergroup',is_forum:true};
type Payload=Record<string,unknown>;

test('topic configuration rejects whole-chat, duplicate, fake decimal and unsafe IDs',()=>{
  for(const bad of ['-123','-123:0','-123:42,-123:42','-0123:42','-9999999999999999:42']){
    assert.throws(()=>loadConfig({TELEGRAM_MEGA_CRUISE_ISSUE_TOPICS:bad}));
  }
  assert.throws(()=>loadConfig({TELEGRAM_MEGA_CRUISE_ISSUES_TOKEN:'ghp_broad-token'}));
  assert.doesNotThrow(()=>loadConfig({TELEGRAM_MEGA_CRUISE_ISSUE_TOPICS:'-123:42'}));
});

async function fixture(withToken:boolean){
  const db=createDbConnection(':memory:');
  runMigrations(db);
  const calls:Array<{method:string;payload:Payload}>=[];
  const admins=new Set([5,6]);
  let mismatched=false;
  const telegramApi:TelegramBotApi={async call(method,payload){
    calls.push({method,payload});
    if(method==='getChatMember'){
      const id=Number(payload.user_id);
      return {status:200,data:{ok:true,result:{status:admins.has(id)?'administrator':'member',
        user:{id:mismatched?id+1:id,is_bot:false}}}};
    }
    return {status:200,data:{ok:true,result:{message_id:calls.length}}};
  }};
  const context=createAppContext(loadConfig({
    TELEGRAM_BOT_TOKEN:'bot-fixture',TELEGRAM_WEBHOOK_SECRET:secret,TELEGRAM_ISSUE_OPERATOR_ID:'7',
    GITHUB_REPO:'dutchiono/TinyFrens',GITHUB_TOKEN:ordinaryToken,
    TELEGRAM_MEGA_CRUISE_ISSUE_TOPICS:'-123:42',
    ...(withToken?{TELEGRAM_MEGA_CRUISE_ISSUES_TOKEN:megaToken}:{}),
  }),db,{telegramApi,now:()=>1000});
  const app=await buildApp({context});
  await app.ready();
  let tick=0;
  const webhook=(payload:Payload,signed=true)=>app.inject({method:'POST',url:'/api/telegram/webhook',
    headers:signed?{'x-telegram-bot-api-secret-token':secret}:{},payload:{update_id:++tick,...payload}});
  const message=(text:string,user=5,topic=42,extra:Payload={})=>webhook({message:{
    chat,message_thread_id:topic,message_id:tick+200,text,from:{id:user},is_topic_message:true,...extra,
  }});
  const tap=(data:string,msgid:number,user=5,topic=42)=>webhook({callback_query:{
    id:'callback-'+tick,data,from:{id:user},message:{chat,message_thread_id:topic,message_id:msgid},
  }});
  const last=()=>calls.at(-1)?.payload;
  return {app,context,db,calls,admins,message,tap,last,webhook,setMismatch:(on:boolean)=>mismatched=on};
}

test('Mega draft without dedicated key is targeted preview-only, even with existing TinyFrens key',async t=>{
  const a=await fixture(false);
  t.after(async()=>{await a.context.telegramModeration.stop();await a.app.close();});
  await a.message('/issue mega-cruise cruise vault is empty');
  assert.match(String(a.last()?.text),/Preview only for straubmike\/mega-cruise/);
  assert.match(String(a.last()?.text),/cruise vault is empty/);
  assert.equal(a.last()?.reply_markup,undefined);
  assert.equal(a.last()?.message_thread_id,42);
  await a.message('/issue mega-cruise not scoped',7,43);
  assert.match(String(a.last()?.text),/not configured in this topic/);
  await a.message('/issue tinyfrens wrong project',5,42);
  assert.match(String(a.last()?.text),/not configured in this topic/);
  await a.message('/issue ordinary legacy path',7,43);
  assert.match(String(a.last()?.text),/Review this exact issue for dutchiono\/TinyFrens/);
});

test('authenticated Mega webhook rechecks named admin at confirmation and uses only dedicated key once',async t=>{
  const a=await fixture(true);
  const fetch0=globalThis.fetch;
  const git:Array<{url:string;authorization:unknown;body:Payload}>=[];
  globalThis.fetch=async(input,init)=>{
    const url=String(input), headers=new Headers(init?.headers);
    assert.equal(url,'https://api.github.com/repos/straubmike/mega-cruise/issues');
    assert.equal(init?.method,'POST');
    assert.equal(init?.redirect,'error');
    git.push({url,authorization:headers.get('Authorization'),body:JSON.parse(String(init?.body))});
    return Response.json({number:31,html_url:'https://github.com/straubmike/mega-cruise/issues/31',title:'Test issue'},{status:201});
  };
  t.after(async()=>{globalThis.fetch=fetch0;await a.context.telegramModeration.stop();await a.app.close();});

  assert.equal((await a.webhook({message:{chat,from:{id:5},text:'/issue bypass'},},false)).statusCode,403);
  assert.equal(a.calls.length,0);
  await a.message('/issue not an admin',11);
  assert.match(String(a.last()?.text),/verified named group admin/);
  assert.equal(a.last()?.reply_markup,undefined);
  await a.message('/issue anonymous is not a reporter',5,42,{sender_chat:chat});
  assert.match(String(a.last()?.text),/verified named group admin/);
  a.setMismatch(true);
  await a.message('/issue identity mismatch');
  assert.match(String(a.last()?.text),/verified named group admin/);
  a.setMismatch(false);

  await a.message('/issue reviewed cruise bug');
  const id=a.calls.length;
  const kb=a.last()?.reply_markup as {inline_keyboard:Array<Array<{callback_data:string}>>};
  const data=kb.inline_keyboard[0][0].callback_data;
  assert.match(String(a.last()?.text),/Review this exact issue for straubmike\/mega-cruise/);
  assert.equal(git.length,0);
  await a.tap(data,id,5,43);
  await a.tap(data,id,6,42);
  a.admins.delete(5);
  await a.tap(data,id);
  assert.match(String(a.last()?.text),/permissions changed/);
  assert.equal(git.length,0);
  a.admins.add(5);
  await Promise.all([a.tap(data,id),a.tap(data,id)]);
  assert.equal(git.length,1);
  assert.equal(git[0].authorization,'Bearer '+megaToken);
  assert.match(String(git[0].body.body),/reviewed cruise bug/);
  assert.doesNotMatch(JSON.stringify(git[0].body),/TinyFrens|-123|fixture/);
  assert.equal(a.context.repos.telegram.getChatForIssue('straubmike/mega-cruise',31),undefined);
});
