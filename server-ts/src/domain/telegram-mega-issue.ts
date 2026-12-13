import type { TelegramBotApi } from '../integrations/telegram-api.js';

export const MEGA_CRUISE_REPO='straubmike/mega-cruise';
type Topic={chatId:number;threadId:number};

export function parseMegaCruiseIssueTopics(value:string):Set<string> {
  if(!value.trim())return new Set();
  const topics=value.split(',').map(item=>item.trim());
  if(topics.length>32||new Set(topics).size!==topics.length)throw Error('Use up to 32 distinct Mega Cruise issue topics.');
  for(const topic of topics){
    if(!/^-[1-9]\d{0,15}:[1-9]\d{0,15}$/.test(topic)||
        topic.split(':').some(id=>!Number.isSafeInteger(Number(id))))
      throw Error('Mega Cruise issue topics require exact numeric group and forum topic IDs.');
  }
  return new Set(topics);
}

export function isMegaCruiseIssueTopic(topics:ReadonlySet<string>,where:Topic):boolean {
  return where.chatId<0&&where.threadId>0&&topics.has(where.chatId+':'+where.threadId);
}

export async function verifyMegaCruiseIssueAdmin(args:{
  api:TelegramBotApi; token:string; topics:ReadonlySet<string>; where:Topic; userId:number;
}):Promise<boolean>{
  if(!isMegaCruiseIssueTopic(args.topics,args.where)||!Number.isSafeInteger(args.userId)||args.userId<=0||!args.token)return false;
  try{
    const {status,data}=await args.api.call('getChatMember',{
      chat_id:args.where.chatId,user_id:args.userId,
    },args.token);
    const result=data?.result as {user?:{id?:number;is_bot?:boolean};status?:string}|undefined;
    return status===200&&data?.ok===true&&result?.user?.id===args.userId&&result?.user?.is_bot!==true&&
      (result.status==='creator'||result.status==='administrator');
  }catch{return false;}
}
