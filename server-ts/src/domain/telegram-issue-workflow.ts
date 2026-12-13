import { randomUUID } from 'node:crypto';

type Data=Record<string,unknown>;
type Scope={chatId:number;threadId:number};
type Preview={repo:string;title:string;body:string};
type Evidence={id:number;author:number;at:number;text:string;bytes:number};
type Draft=Preview & Scope & {senderId:number;previewId:number;expires:number;usesContext:boolean};
type EnablePreview=Scope & {id:string;senderId:number;previewId?:number;expires:number};
type Io={
  send:(scope: Scope,payload: Data)=>Promise<number|undefined>;
  ack:(id:string,text:string)=>Promise<void>;
};

const object=(v:unknown):Data=>v&&typeof v==='object'?v as Data:{};
const positive=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
const repository=/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;

function scope(m:Data):Scope|undefined{
  const chat=object(m.chat);
  if(typeof chat.id!=='number'||!Number.isSafeInteger(chat.id)||chat.id===0||
      !['private','group','supergroup'].includes(String(chat.type)))return;
  if(m.message_thread_id!==undefined&&!positive(m.message_thread_id))return;
  if(m.is_topic_message===true&&!positive(m.message_thread_id))return;
  return {chatId:chat.id,threadId:positive(m.message_thread_id)?m.message_thread_id:0};
}

function clean(raw:unknown){
  if(typeof raw!=='string')return '';
  return raw
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,'')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,'[redacted private key]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|gsk_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{32,}|\d{6,16}:[A-Za-z0-9_-]{28,})\b/g,'[redacted token]')
    .replace(/\b(authorization|password|passphrase|secret|api[_-]?key|token)\s*[:=]\s*(?:Bearer\s+)?\S+/gi,'$1=[redacted]')
    .replace(/\b[^\s@<>()]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi,'[redacted email]')
    .trim();
}

export function createTelegramIssueWorkflow(options:{
  now:()=>number;
  ownerId:string|undefined;
  reporterIds?:readonly string[];
  repo:(where:Scope)=>string|undefined;
  routedIssue?:(where:Scope)=>{alias:string;repo:string}|undefined;
  checkRoutedReporter?:(where:Scope,userId:number)=>Promise<boolean>;
  handle?:string;
  rate?:(chatId:number)=>void;
  useContext?:(where:Scope)=>boolean;
  topicSetting?:(where:Scope)=>{enabled:boolean;changedAt:number}|undefined;
  saveTopicSetting?:(where:Scope,enabled:boolean,changedAt:number)=>void;
  publish:(preview:Preview,scope:Scope)=>Promise<number|undefined>;
  canPublish?:(where:Scope)=>boolean;
}){
  const ttl=600; // context.now() is in seconds
  const drafts=new Map<string,Draft>();
  const seen=new Map<string,number>();
  const evidence=new Map<string,Evidence[]>();
  const enablePreviews=new Map<string,EnablePreview>();
  const canManage=(sender:Data)=>positive(sender.id)&&sender.is_bot!==true&&String(sender.id)===options.ownerId;
  const contextState=(where:Scope)=>{
    const setting=options.topicSetting?.(where);
    return setting??{enabled:options.useContext?.(where)===true,changedAt:0};
  };
  const clearTopic=(where:Scope)=>{
    const key=sameTopic(where);
    evidence.delete(key);
    enablePreviews.delete(key);
    for(const [id,d] of drafts)
      if(d.usesContext&&sameTopic(d)===key)drafts.delete(id);
  };
  const contextTTL=45*60, gap=10*60, topicBytes=24_000, topicCount=32;
  const sameTopic=(where:Scope)=>where.chatId+':'+where.threadId;
  const signal=/\b(?:bug|broken|error|blank|empty|fail(?:ed|s|ing)?|stuck|freeze[sd]?|crash(?:ed|es)?|missing|can't|cannot|won't|doesn.t|not working|not showing)\b/i;
  const reproduce=/\b(?:after|when|step|open|click|press|tap|repro(?:duce|duced)?|reload|navigate)\b/i;
  const expected=/\b(?:expected|should|supposed to|normally)\b/i;
  const stopWords=new Set(['after','again','been','does','from','have','should','there','they','this','when','with','your','that','then','what','error','broken']);
  const terms=(text:string)=>new Set((text.toLowerCase().match(/[a-z0-9-]{4,}/g)??[]).filter(x=>!stopWords.has(x)));
  const reporters=new Set([options.ownerId,...(options.reporterIds??[])].filter(Boolean));
  const isReporter=(sender:Data)=>positive(sender.id)&&sender.is_bot!==true&&reporters.has(String(sender.id));
  const prune=()=>{
    const time=options.now();
    for(const [id,d] of drafts)if(d.expires<=time)drafts.delete(id);
    for(const [id,at] of seen)if(at<=time)seen.delete(id);
    for(const [key,p] of enablePreviews)if(p.expires<=time)enablePreviews.delete(key);
    for(const [topic,rows] of evidence){
      const fresh=rows.filter(row=>time-row.at<contextTTL);
      if(!fresh.length)evidence.delete(topic);
      else if(fresh.length!==rows.length)evidence.set(topic,fresh);
    }
  };
  function summarize(where:Scope){
    if(!contextState(where).enabled)return;
    const history=evidence.get(sameTopic(where))??[];
    const rows=history.filter(row=>options.now()-row.at<contextTTL);
    if(!rows.length)return;
    // Find the newest actual issue signal, not just the newest chat burst.
    // Casual discussion after a pause must not hide the earlier incident.
    let index=rows.length-1;
    while(index>=0&&(!signal.test(rows[index].text)||rows[index].text.length<12))index--;
    if(index<0)return;
    let start=index,end=index;
    while(start>0&&rows[start].at-rows[start-1].at<=gap)start--;
    while(end+1<rows.length&&rows[end+1].at-rows[end].at<=gap)end++;
    const active=rows.slice(start,end+1);
    const observed=rows[index];
    const keywords=terms(observed.text);
    const relevant=(row:Evidence)=>{
      if(row.id===observed.id)return false;
      const near=Math.abs(row.at-observed.at)<=3*60;
      if(!near)return false;
      return row.author===observed.author||[...terms(row.text)].some(word=>keywords.has(word));
    };
    const how=[...active].reverse().find(row=>relevant(row)&&reproduce.test(row.text)&&!expected.test(row.text));
    const outcome=[...active].reverse().find(row=>relevant(row)&&expected.test(row.text));
    return {
      observed:observed.text,
      body:['## What happened',observed.text,
        ...(how?['## Reproduction clue',how.text]:[]),
        ...(outcome?['## Expected behavior',outcome.text]:[]),
      ].join('\n\n'),
    };
  }
  return {
    remember(m:Data){
      const where=scope(m),from=object(m.from),now=options.now();
      if(!where||m.sender_chat||from.is_bot===true||!positive(from.id)||!positive(m.message_id))return;
      const setting=contextState(where);
      if(!setting.enabled)return;
      if(typeof m.text!=='string'||/^\s*\//.test(m.text))return;
      const at=positive(m.date)?Math.min(m.date,now):now;
      if(now-at>=contextTTL||at<=setting.changedAt)return;
      const text=clean(m.text).replace(/\s+/g,' ').slice(0,850);
      if(!text)return;
      prune();
      const key=sameTopic(where);
      if(!evidence.has(key)&&evidence.size>=topicCount)evidence.delete(evidence.keys().next().value!);
      const rows=evidence.get(key)??[];
      if(rows.some(row=>row.id===m.message_id))return;
      rows.push({id:m.message_id,author:from.id,at,text,bytes:Buffer.byteLength(text)+32});
      if(rows.length>1&&rows.at(-2)!.at>at)rows.sort((a,b)=>a.at-b.at||a.id-b.id);
      let bytes=rows.reduce((sum,row)=>sum+row.bytes,0);
      while(bytes>topicBytes&&rows.length>0)bytes-=rows.shift()!.bytes;
      evidence.delete(key);
      evidence.set(key,rows);
    },
    async draft(m:Data,io:Io){
      prune();
      const here=scope(m);
      const sender=object(m.from);
      const raw=typeof m.text==='string'?m.text:'';
      const command=raw.match(/^\/issue(?:@(\w+))?(?:\s+([\s\S]*))?$/i);
      if(!here||!command||!positive(m.message_id))return;
      const expected=(options.handle||'tinyfrensbot').replace(/^@/,'').toLowerCase();
      if(command[1]&&command[1].toLowerCase()!==expected)return;
      const tell=(text:string,extra:Data={})=>io.send(here,{text,reply_to_message_id:m.message_id,...extra});
      const manage=command[2]?.trim().toLowerCase();
      if(manage==='enable'||manage==='disable'){
        if(m.sender_chat||!canManage(sender)){
          await tell('Only the configured TinyFrens issue operator can change lookback.');
          return;
        }
        if(!options.saveTopicSetting||here.chatId>0||object(m.chat).is_forum===true&&here.threadId===0){
          await tell('Run this in the exact group topic where you want issue lookback. It cannot be enabled from a DM or an unnamed forum thread.');
          return;
        }
        const key=sameTopic(here);
        if(manage==='disable'){
          options.saveTopicSetting(here,false,options.now());
          clearTopic(here);
          await tell('Issue lookback is off in this topic. Its buffered context and unposted context drafts were cleared. Explicit text/reply reports still work.');
          return;
        }
        if(contextState(here).enabled){
          await tell('Issue lookback is already enabled in this topic. Use /issue disable to stop and clear it.');
          return;
        }
        if(enablePreviews.has(key)||enablePreviews.size>=32){
          await tell('An opt-in is already pending here, or too many are pending. Nothing was changed.');
          return;
        }
        const id=randomUUID();
        const pending={...here,id,senderId:sender.id as number,expires:options.now()+ttl} as EnablePreview;
        enablePreviews.set(key,pending);
        const previewId=await tell(
          'Enable issue lookback for this topic only? After confirming, TinyFrens will keep up to 45 minutes of new text it sees in this topic in memory, with a size limit. It cannot read old messages. It drafts locally without sending messages to AI. Only a reviewed report you approve is posted to GitHub, where it may be public. Use /issue disable here to stop and clear the buffer. The setting survives a restart, but the message buffer does not.',
          {reply_markup:{inline_keyboard:[[
            {text:'Enable in this topic',callback_data:'issue:enable:'+id},
            {text:'Cancel',callback_data:'issue:cancel-enable:'+id},
          ]]}},
        );
        if(enablePreviews.get(key)!==pending)return;
        if(positive(previewId))pending.previewId=previewId;
        else enablePreviews.delete(key);
        return;
      }
      const routed=options.routedIssue?.(here);
      const textTail=command[2]?.trim()??'';
      const alias=/^(mega-cruise|tinyfrens)(?:\s+|$)/i.exec(textTail);
      if(alias&&alias[1].toLowerCase()!==(routed?.alias??'tinyfrens')){
        await tell('That project is not configured in this topic. Nothing has been posted.');
        return;
      }
      if(m.sender_chat||!positive(sender.id)||sender.is_bot===true||
          !(routed?await options.checkRoutedReporter?.(here,sender.id):isReporter(sender))){
        await tell(routed?'Only a verified named group admin can draft Mega Cruise issues in this topic.':
          'Only the configured issue reporter can file from Telegram. Ask them to quote the relevant details.');
        return;
      }
      const repo=routed?.repo??options.repo(here);
      if(!repo||!repository.test(repo)||['.','..'].includes(repo.split('/')[1])){
        await tell('GitHub issue filing is not configured. Nothing was posted.');
        return;
      }
      const rawReport=clean(alias?textTail.slice(alias[0].length):textTail);
      const useRecent=/^(?:recent|last\s*(?:25)?|25|history)$/i.test(rawReport);
      const report=useRecent?'':rawReport;
      const replied=object(m.reply_to_message);
      const there=scope(replied);
      const quote=there?.chatId===here.chatId&&there.threadId===here.threadId&&positive(replied.message_id)&&
          object(replied.from).is_bot!==true&&!replied.sender_chat
        ? clean(replied.text??replied.caption) : '';
      const contextBefore=contextState(here);
      const derived=!report&&(!quote||useRecent)?summarize(here):undefined;
      if(!report&&!quote&&!derived){
        await tell('I couldn’t identify an issue in this topic’s recent discussion. Write /issue followed by what happened, or reply /issue to the relevant message. Nothing has been posted.');
        return;
      }
      const text=[report,quote?'Selected reply\n'+quote:''].filter(Boolean).join('\n\n');
      if(text.length>2200){
        await tell('The selected report is too long. Use /issue and paste only the relevant details (up to 2,200 characters). Nothing has been posted.');
        return;
      }
      const source=here.chatId+':'+here.threadId+':'+m.message_id;
      if(seen.has(source))return;
      if(seen.size>=1024||drafts.size>=128){
        await tell('Too many active drafts. Try again shortly. Nothing has been posted.');
        return;
      }
      try{options.rate?.(here.chatId);}catch{
        await tell('Too many issue requests. Wait a little before trying again.');
        return;
      }
      seen.set(source,options.now()+ttl); // save before awaiting Telegram to prevent duplicate previews
      const title=('Report: '+(derived?.observed||report||quote).replace(/\s+/g,' ')).slice(0,100);
      const body=derived?.body??('## What happened\n\n'+text);
      const provenance=derived?'I extracted possible evidence locally from this topic; check that it belongs together.':'Only your selected text or reply was used.';
      if(options.canPublish?.(here)===false){
        const prefix=routed?'Preview only for '+repo+': ':'Preview only: ';
        await tell(prefix+'GitHub posting is not connected. '+provenance+' Nothing was posted.\n\nTITLE: '+title+'\n\n'+body);
        return;
      }
      const id=randomUUID();
      const previewId=await tell(
        'Review this exact issue for '+repo+'. It may be public. '+provenance+' No AI service was called. Only the requester can post it.\n\nTITLE: '+title+'\n\n'+body,
        {reply_markup:{inline_keyboard:[[
          {text:'Post issue',callback_data:'issue:post:'+id},
          {text:'Discard',callback_data:'issue:drop:'+id},
        ]]}},
      );
      if(!positive(previewId)||!positive(sender.id))return;
      const after=contextState(here);
      if(derived&&(!after.enabled||after.changedAt!==contextBefore.changedAt))return;
      drafts.set(id,{...here,senderId:sender.id,previewId,expires:options.now()+ttl,repo,title,body,usesContext:Boolean(derived)});
    },
    async callback(query:Data,io:Io){
      prune();
      const match=String(query.data??'').match(/^issue:(post|drop|enable|cancel-enable):([a-f0-9-]{36})$/);
      if(!match||typeof query.id!=='string'||!query.id)return;
      const m=object(query.message),sender=object(query.from),here=scope(m);
      if(match[1]==='enable'||match[1]==='cancel-enable'){
        const pending=here?enablePreviews.get(sameTopic(here)):undefined;
        if(!here||!pending||pending.id!==match[2]||!canManage(sender)||pending.senderId!==sender.id||
            !positive(pending.previewId)||pending.previewId!==m.message_id){
          await io.ack(query.id,'This opt-in isn’t yours or has expired.');
          return;
        }
        enablePreviews.delete(sameTopic(here));
        if(match[1]==='cancel-enable'){
          await io.ack(query.id,'Nothing changed.');
          return;
        }
        if(!options.saveTopicSetting)return;
        options.saveTopicSetting(here,true,options.now());
        await io.ack(query.id,'Issue lookback is enabled in this topic.');
        await io.send(here,{text:'Issue lookback is on here. It starts with new messages only. Use /issue for a preview or /issue disable to stop and clear it.'});
        return;
      }
      const draft=drafts.get(match[2]);
      if(!here||!draft||!positive(sender.id)||sender.is_bot===true||draft.senderId!==sender.id||
          draft.chatId!==here.chatId||draft.threadId!==here.threadId||draft.previewId!==m.message_id){
        await io.ack(query.id,'This draft isn’t yours or has expired.');
        return;
      }
      const routed=options.routedIssue?.(here);
      const authorized=routed?await options.checkRoutedReporter?.(here,sender.id):isReporter(sender);
      if(!authorized||drafts.get(match[2])!==draft||draft.expires<=options.now()||draft.usesContext&&!contextState(here).enabled){
        await io.ack(query.id,'This draft is no longer active or your issue permissions changed.');
        return;
      }
      drafts.delete(match[2]); // atomically consume after any async authority check, before publishing
      if(match[1]==='drop'){
        await io.ack(query.id,'Draft discarded.');
        return;
      }
      if((routed?.repo??options.repo(here))!==draft.repo||options.canPublish?.(here)===false){
        await io.ack(query.id,'The destination changed. Start a new draft.');
        return;
      }
      await io.ack(query.id,'Submitting this reviewed draft…');
      let number;
      try{number=await options.publish({repo:draft.repo,title:draft.title,body:draft.body},here);}
      catch{/* The post may already exist; never repeat it automatically. */}
      await io.send(here,{text:positive(number)
        ? 'Opened issue #'+number+' in '+draft.repo+'\nhttps://github.com/'+draft.repo+'/issues/'+number
        : 'GitHub did not confirm the post. Check '+draft.repo+' before trying again to avoid a duplicate.'});
    },
  };
}
