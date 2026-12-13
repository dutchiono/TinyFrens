import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { createAppContext } from '../../src/context.js';
import { createDbConnection } from '../../src/db/connection.js';
import { runMigrations } from '../../src/db/migrations.js';
import type { FrenRelayHostOptions } from '../../src/integrations/telegram-fren-relay.js';

const OWNER=101, CHAT=-999, TOPIC=44, SECRET='synthetic-hook-secret', TOKEN='existing-fixture-bot-key';
const dm={id:OWNER,type:'private'},group={id:CHAT,type:'supergroup',is_forum:true};
type Bag=Record<string,unknown>;
type Dispatch=ReturnType<FrenRelayHostOptions['create']>;
type Bind=Parameters<FrenRelayHostOptions['create']>[0];
type Options={enrollment?:boolean;withAuth?:boolean;injected?:boolean;act?:(bind:Bind,update:Bag)=>Promise<boolean>;blocked?:ReadonlySet<number>;fail?:boolean};

async function fixture({enrollment=false,withAuth=true,injected=true,act,blocked=new Set(),fail=false}:Options={}){
  const db=createDbConnection(':memory:');runMigrations(db);
  const sends:Array<{method:string;payload:Bag;token:string}>=[], offered:number[]=[],moderation:number[]=[];
  let bound=0;let adapter:Bind|undefined;
  const context=createAppContext(loadConfig({
    TELEGRAM_BOT_TOKEN:TOKEN,TELEGRAM_BOT_USERNAME:'TinyFrensBot',TELEGRAM_DEPLOY_OWNER_ID:String(OWNER),
    ...(withAuth?{TELEGRAM_WEBHOOK_SECRET:SECRET}:{}),
  }),db,{now:()=>1000,telegramApi:{async call(method,payload,token){
    sends.push({method,payload,token});
    if(fail)throw Error('synthetic outbound failure');
    return {status:200,data:{ok:true,result:{message_id:88}}};
  }}});
  context.telegramModeration.handleUpdate=async update=>{
    const id=(update as Bag).update_id as number;
    moderation.push(id);return blocked.has(id);
  };
  const frenRelay:FrenRelayHostOptions={
    topics:[{chatId:CHAT,threadId:TOPIC}],
    ...(enrollment?{topicEnrollment:true}:{}),
    create(bind):Dispatch{
      adapter=bind;bound++;
      assert.deepEqual(Object.keys(bind).sort(),['handle','telegram']);
      assert.equal(bind.handle,'TinyFrensBot');
      return async(update)=>{
        const u=update as Bag;
        offered.push(u.update_id as number);
        if(act)return act(bind,u);
        const m=u.message as Bag;
        const thread=m.message_thread_id;
        await bind.telegram('sendMessage',{chat_id:(m.chat as Bag).id,...(thread?{message_thread_id:thread}:{}),text:'fixture Fren'});
        return true;
      };
    },
  };
  const app=await buildApp({context,...(injected?{frenRelay}:{})});
  const inject=(id:number,text:string,options:{chat?:Bag;thread?:number;header?:string|null;sender?:number;extra?:Bag}={})=>{
    const c=options.chat??group;
    return app.inject({method:'POST',url:'/api/telegram/webhook',headers:options.header===null?{}:{
      'x-telegram-bot-api-secret-token':options.header??SECRET},payload:{update_id:id,message:{
      chat:c,from:{id:options.sender??OWNER},text,message_id:id,...(c===group?{message_thread_id:options.thread??TOPIC}:{}),...options.extra,
    }}});
  };
  return {sends,offered,moderation,adapter,bound,inject,async close(){await context.telegramModeration.stop();await app.close();}};
}

test('actual host webhook rejects bad/absent secret before dispatch/moderation/outgoing calls',async t=>{
  const f=await fixture();t.after(f.close);
  assert.equal((await f.inject(1,'/ask test',{header:'wrong'})).statusCode,403);
  assert.equal((await f.inject(2,'/ask test',{header:null})).statusCode,403);
  assert.deepEqual(f.offered,[]);assert.deepEqual(f.sends,[]);assert.deepEqual(f.moderation,[]);
  assert.equal((await f.inject(3,'/ask@TinyFrensBot test')).statusCode,200);
  assert.deepEqual(f.offered,[3]);assert.deepEqual(f.moderation,[3]);
  assert.deepEqual(f.sends,[{method:'sendMessage',payload:{chat_id:CHAT,message_thread_id:TOPIC,text:'fixture Fren'},token:TOKEN}]);
  await f.inject(3,'/ask@TinyFrensBot test');
  assert.equal(f.sends.length,1);
});

test('game controls / lookback enable/disable survive; no bridge offers for out-of-scope or blocked events',async t=>{
  const f=await fixture({blocked:new Set([1,2,3,4,5,6,7,8,9,10])});t.after(f.close);
  for(const [i,text]of ['/game','/filters','/issue','/issue enable','/issue disable','ordinary text','/ask@OtherTelegram','/ask filtered'].entries())await f.inject(i+1,text);
  await f.inject(9,'/ask other topic',{thread:45});
  await f.inject(10,'/ask forwarded',{extra:{forward_origin:{type:'hidden_user'}}});
  assert.deepEqual(f.offered,[]);assert.deepEqual(f.sends,[]);
  assert.deepEqual(f.moderation,[1,2,3,4,5,6,7,8,9,10]);
});

test('untouched decline falls through to legacy owner setup; unused binding cannot send',async t=>{
  const f=await fixture({act:async()=>false});t.after(f.close);
  const response=await f.inject(1,'/setup',{chat:dm});
  assert.equal(response.statusCode,200);assert.deepEqual(f.offered,[1]);assert.deepEqual(f.moderation,[1]);
  assert.equal(f.sends.length,1);assert.match(String(f.sends[0].payload.text),/provider/i);
  await assert.rejects(f.adapter!.telegram('sendMessage',{chat_id:OWNER,text:'out of event'}),/no current update/);
  assert.equal(f.sends.length,1);
});

test('send attempted then false, transport rejection, or scoped destination rejection never falls back',async t=>{
  for(const mode of ['false-after-send','network','other-chat'] as const){
    const f=await fixture({fail:mode==='network',act:async bind=>{
      await bind.telegram('sendMessage',{chat_id:mode==='other-chat'?999:OWNER,text:'only one path'});
      return false;
    }});
    t.after(f.close);
    assert.equal((await f.inject(1,'/setup',{chat:dm})).statusCode,200);
    await f.inject(1,'/setup',{chat:dm});
    assert.deepEqual(f.offered,[1]);assert.equal(f.sends.length,mode==='other-chat'?0:1);
    assert.ok(f.sends.every(x=>x.token===TOKEN&&x.payload.text==='only one path'));
  }
});

test('default and missing webhook auth never instantiate a Fren dispatcher',async t=>{
  for(const opt of [{injected:false},{withAuth:false}]){
    const f=await fixture(opt);t.after(f.close);
    assert.equal(f.bound,0);
    await f.inject(1,'/setup',{chat:dm});
    assert.deepEqual(f.offered,[]);
  }
});

test('existing owner enrollment and assistant /help are separately injected exact-topic candidates',async t=>{
  const f=await fixture({enrollment:true,act:async()=>true});t.after(f.close);
  assert.equal((await f.inject(1,'/fren enable',{header:'wrong'})).statusCode,403);
  await f.inject(2,'/fren enable',{sender:102});
  await f.inject(3,'/fren enable',{thread:45});
  await f.inject(4,'/fren enable',{extra:{sender_chat:group}});
  await f.inject(5,'/fren@TinyFrensBot enable');
  await f.inject(6,'/help@TinyFrensBot');
  await f.inject(7,'/fren disable');
  assert.deepEqual(f.offered,[5,6,7]);
  const off=await fixture({act:async()=>true});t.after(off.close);
  await off.inject(8,'/fren enable');
  assert.deepEqual(off.offered,[]);
});
