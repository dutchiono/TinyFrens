import { AsyncLocalStorage } from 'node:async_hooks';
import type { TelegramBotApi } from './telegram-api.js';

type Bag=Record<string,unknown>;
type Sender=(method:string,payload:Bag)=>Promise<unknown>;
export interface FrenRelayHostOptions {
  topics: readonly { chatId:number; threadId:number }[];
  topicEnrollment?:true;
  create(options:{ readonly handle:string; readonly telegram:Sender }):(update:unknown)=>Promise<boolean>;
}
type Scope={id:number;chat:number;thread:number;callback?:string};
const bag=(value:unknown):Bag|undefined=>value&&typeof value==='object'&&!Array.isArray(value)?value as Bag:undefined;
const isInt=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value);
const forwarded=(m:Bag)=>Boolean(m.forward_origin||m.forward_date||m.forward_from||m.forward_from_chat||m.sender_chat||m.is_automatic_forward);
const command=/^\/(ask|status|help|fren|setup|issue|start)(?:@(\w{5,32}))?(?:\s+([\s\S]*))?$/i;

export function createFrenRelayHost(options:FrenRelayHostOptions,deps:{
  api:TelegramBotApi;token:string;secret:string;handle:string;ownerId?:string;now:()=>number;warn:()=>void;
}){
  if(!deps.token||!deps.secret)return undefined;
  const tags=new Set<string>();
  if(!Array.isArray(options.topics)||options.topics.length>32)throw Error('Invalid Fren relay scope');
  for(const x of options.topics){
    if(!isInt(x.chatId)||x.chatId>=0||!isInt(x.threadId)||x.threadId<0)throw Error('Invalid Fren relay scope');
    const k=x.chatId+':'+x.threadId;
    if(tags.has(k))throw Error('Duplicate Fren relay scope');
    tags.add(k);
  }
  const target=deps.handle.toLowerCase();
  if(!/^\w{5,32}$/.test(target))throw Error('Invalid existing Telegram identity');
  function scope(update:unknown):Scope|undefined{
    const u=bag(update);if(!u||!isInt(u.update_id)||u.update_id<0)return;
    const c=bag(u.callback_query);
    const m=bag(c?c.message:u.message);
    const who=bag(c?c.from:m?.from),chat=bag(m?.chat);
    if(!m||!chat||!isInt(chat.id)||!who||!isInt(who.id)||who.is_bot===true||forwarded(m))return;
    const thread=m.message_thread_id??0;
    if(!isInt(thread)||thread<0)return;
    const dm=chat.type==='private';
    if(dm){
      if(thread!==0||chat.id!==who.id||String(who.id)!==deps.ownerId)return;
    }else{
      if(!['group','supergroup'].includes(String(chat.type))||(thread===0&&chat.is_forum===true)||!tags.has(chat.id+':'+thread))return;
    }
    if(c){
      if(typeof c.id!=='string'||c.id.length<1||c.id.length>128||typeof c.data!=='string')return;
      const enroll=options.topicEnrollment===true&&!dm&&chat.is_forum===true&&thread>0&&String(who.id)===deps.ownerId&&/^fren:enroll:[a-f0-9-]{36}$/.test(c.data);
      if(!enroll && (dm?!/^fren:setup:[a-zA-Z0-9:_-]{1,48}$/.test(c.data):!/^fren:(?:post|drop):[a-f0-9-]{36}$/.test(c.data)))return;
      return {id:u.update_id,chat:chat.id,thread,callback:c.id};
    }
    const text=typeof m.text==='string'?m.text.trim():'';
    const cmd=text.match(command);
    const name=cmd?.[1]?.toLowerCase(),suffix=cmd?.[2]?.toLowerCase(),arg=cmd?.[3]?.trim()??'';
    if(suffix&&suffix!==target)return;
    if(dm){
      if(!(name==='setup'||(name==='start'&&arg==='setup')))return;
    }else if(name==='fren'||name==='help'){
      if(options.topicEnrollment!==true||chat.is_forum!==true||thread<=0)return;
      if(name==='fren'&&(String(who.id)!==deps.ownerId||!/^(enable|disable)$/i.test(arg)))return;
    }else if(name==='issue'){
      const first=arg.split(/\s+/,1)[0].toLowerCase();
      if(!first||first==='enable'||first==='disable')return;
    }else if(name!=='ask'&&name!=='status'&&name!=='setup'&&!(!cmd&&text.toLowerCase().startsWith('@'+target+' ')))return;
    return {id:u.update_id,chat:chat.id,thread};
  }
  const io=new AsyncLocalStorage<{scope:Scope;active:boolean;attempted:boolean;calls:number}>();
  const dispatch=options.create({
    handle:deps.handle,
    async telegram(method,payload){
      const active=io.getStore();
      if(!active?.active)throw Error('Fren relay send has no current update');
      active.attempted=true;
      if(++active.calls>4)throw Error('Fren relay output limit');
      if(method==='sendMessage'){
        if(payload.chat_id!==active.scope.chat||(payload.message_thread_id??0)!==active.scope.thread
          ||typeof payload.text!=='string'||payload.text.length>4096)throw Error('Fren relay output outside its scope');
        if(Object.keys(payload).some(k=>!['chat_id','message_thread_id','text','link_preview_options','reply_markup'].includes(k)))throw Error('Invalid Fren relay message');
      }else if(method==='answerCallbackQuery'){
        if(!active.scope.callback||payload.callback_query_id!==active.scope.callback||typeof payload.text!=='string'||payload.text.length>200
          ||Object.keys(payload).some(k=>!['callback_query_id','text'].includes(k)))throw Error('Invalid Fren relay callback');
      }else throw Error('Unsupported Fren relay action');
      const sent=await deps.api.call(method,payload,deps.token);
      if(sent.status!==200||sent.data?.ok!==true)throw Error('Fren relay delivery unavailable');
      return sent.data?.result;
    },
  });
  if(typeof dispatch!=='function')throw Error('Missing Fren relay dispatch');
  const consumed=new Map<number,number>();
  return {
    admits(update:unknown){return Boolean(scope(update));},
    async offer(update:unknown){
      const admitted=scope(update);
      if(!admitted)return false;
      const now=deps.now();
      for(const [id,expires] of consumed){if(expires<=now)consumed.delete(id);}
      if(consumed.has(admitted.id)||consumed.size>=4096)return true;
      consumed.set(admitted.id,now+900);
      const state={scope:admitted,active:true,attempted:false,calls:0};
      try{
        const result=await io.run(state,()=>dispatch(update));
        if(result===false&&!state.attempted){consumed.delete(admitted.id);return false;}
        return true;
      }catch{try{deps.warn();}catch{/* fixed report only */}return true;}
      finally{state.active=false;}
    },
  };
}
