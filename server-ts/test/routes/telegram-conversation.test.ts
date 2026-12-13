import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { createAppContext } from '../../src/context.js';
import { createDbConnection } from '../../src/db/connection.js';
import { runMigrations } from '../../src/db/migrations.js';
import { TelegramApiResponse, TelegramBotApi } from '../../src/integrations/telegram-api.js';

class FakeTelegramApi implements TelegramBotApi {
  calls: { method: string; payload: Record<string, unknown> }[] = [];

  async call(method: string, payload: Record<string, unknown>): Promise<TelegramApiResponse> {
    this.calls.push({ method, payload });
    return { data: { ok: true, result: method === 'sendMessage' ? { message_id: this.calls.length } : {} }, status: 200 };
  }
}

describe('Telegram conversation and issue orchestration', () => {
  let app: FastifyInstance;
  let context: ReturnType<typeof createAppContext>;
  let api: FakeTelegramApi;
  let createdIssue: Record<string, unknown> | null;
  let issuePrompt = '';
  const outboundAi: {url:string;body:string}[] = [];
  let nextOpenrouterStatus = 200;
  let now=1000;
  const originalFetch = globalThis.fetch;

  before(async () => {
    const db = createDbConnection(':memory:');
    runMigrations(db);
    api = new FakeTelegramApi();
    createdIssue = null;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://openrouter.ai/api/v1/chat/completions') {
        outboundAi.push({url,body:String(init?.body || '')});
        if (nextOpenrouterStatus !== 200) return new Response('private provider failure', {status:nextOpenrouterStatus});
        return Response.json({choices:[{message:{content:'OpenRouter reply'}}]});
      }
      if (url.includes('generateContent')) {
        outboundAi.push({url,body:String(init?.body || '')});
        const body = JSON.parse(String(init?.body || '{}'));
        const system = String(body.systemInstruction?.parts?.[0]?.text || '');
        if (system.includes('single GitHub issue')) {
          issuePrompt = String(body.contents?.[0]?.parts?.[0]?.text || '');
        }
        const text = system.includes('single GitHub issue')
          ? 'TITLE: Fix empty vault\nLABELS: bug\n---\n## What happened\n- Ada saw an empty vault\n\n## Suggested next steps\n- Reproduce it'
          : 'Never expose token=super-secret-value-12345';
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });
      }
      if (url.endsWith('/labels?per_page=100')) {
        return new Response(JSON.stringify([{ name: 'bug' }, { name: 'telegram' }]), { status: 200 });
      }
      if (url.endsWith('/issues')) {
        createdIssue = JSON.parse(String(init?.body || '{}'));
        return new Response(JSON.stringify({
          number: 77,
          html_url: 'https://github.com/dutchiono/TinyFrens/issues/77',
          title: 'Fix empty vault',
          labels: [{ name: 'bug' }],
        }), { status: 201 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
    context = createAppContext(loadConfig({
      TELEGRAM_BOT_TOKEN: 'bot-token',
      TELEGRAM_WEBHOOK_SECRET: 'webhook-secret',
      TELEGRAM_ISSUE_OPERATOR_ID: '5',
      TELEGRAM_ISSUE_REPORTER_IDS: '6',
      TELEGRAM_ISSUE_CONTEXT_TOPICS: '-30:12',
      TELEGRAM_MINIAPP_URL: 'https://tinyfrens.lol/web/',
      TELEGRAM_MINIAPP_DEEP_LINK: 'https://t.me/TinyFrensBot?startapp=party',
      GEMINI_API_KEY: 'ai-key',
      GEMINI_MODEL: 'gemini-test',
      TELEGRAM_OPENROUTER_API_KEY: 'router-fixture-key',
      GITHUB_TOKEN: 'gh-token',
      GITHUB_REPO: 'dutchiono/TinyFrens',
      GITHUB_ISSUE_LABELS: 'telegram',
    }), db, { telegramApi: api, now: () => now });
    app = await buildApp({ context });
    await app.ready();
  });

  after(async () => {
    globalThis.fetch = originalFetch;
    await context.telegramModeration.stop();
    await app.close();
  });

  async function webhook(payload: Record<string, unknown>) {
    return app.inject({
      method: 'POST',
      url: '/api/telegram/webhook',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': 'webhook-secret',
      },
      payload,
    });
  }

  test('serves start, group-added, and help messages', async () => {
    await webhook({ message: { message_id: 1, text: '/start link', chat: { id: 1, type: 'private' }, from: { id: 5 } } });
    const startMarkup = api.calls.at(-1)?.payload.reply_markup as any;
    assert.match(startMarkup.inline_keyboard[0][0].url, /^https:\/\/tinyfrens\.lol\/web\/\?community-link=/);

    await webhook({ my_chat_member: { chat: { id: -10, type: 'group', title: 'Tiny Crew' }, new_chat_member: { status: 'member' } } });
    assert.match(String(api.calls.at(-1)?.payload.text), /Tiny Crew/);

    await webhook({ message: { message_id: 2, text: '/help', chat: { id: 1, type: 'private' }, from: { id: 5 } } });
    assert.match(String(api.calls.at(-1)?.payload.text), /TinyFrens — Commands/);
    assert.equal(api.calls.at(-1)?.payload.reply_to_message_id, 2);

    await webhook({ message: { message_id: 22, text: '/gamehelp', chat: { id: -10, type: 'group' }, from: { id: 5 } } });
    assert.match(String(api.calls.at(-1)?.payload.text), /Safe scan/);

    await webhook({ message: { message_id: 23, text: '/showhelp', chat: { id: 1, type: 'private' }, from: { id: 5 } } });
    assert.match(String(api.calls.at(-1)?.payload.text), /Use for \/show/);
    assert.match(String(api.calls.at(-1)?.payload.text), /exact Telegram slot/);
  });

  test('answers common help questions locally without asking the AI provider', async () => {
    await webhook({ message: {
      message_id: 24,
      text: '@TinyFrensBot how does the scrap game work?',
      chat: { id: -20, type: 'group' },
      from: { id: 5, first_name: 'Ada' },
    } });
    const sent = api.calls.at(-1)?.payload;
    assert.match(String(sent?.text), /Group Scrap Run/);
    assert.equal(sent?.parse_mode, 'HTML');
  });

  test('answers mentions, redacts generated secrets, and threads the reply', async () => {
    await webhook({ message: {
      message_id: 3,
      text: 'hi @TinyFrensBot',
      chat: { id: -20, type: 'group' },
      from: { id: 5, first_name: 'Ada' },
    } });
    const sent = api.calls.at(-1)?.payload;
    assert.match(String(sent?.text), /\[REDACTED\]/);
    assert.doesNotMatch(String(sent?.text), /super-secret/);
    assert.equal(sent?.reply_to_message_id, 3);
  });


  test('explicit current-message AI excludes history, replies, forwards and wrong-bot commands', async () => {
    const chat = { id: -55, type: 'supergroup', is_forum:true };
    const post = (text:string, message_id:number, extra:Record<string,unknown>={}) =>
      webhook({message:{text, message_id, chat, from:{id:5,first_name:'DO NOT FORWARD NAME'},message_thread_id:88,...extra}});
    const prior = outboundAi.length;
    await post('never transfer ambient old message', 202);
    await post('never transfer reply text', 203, {reply_to_message:{from:{is_bot:true,username:'TinyFrensBot'},text:'reply context'}});
    await post('/ask@OtherBot @TinyFrensBot skip', 204);
    await post('@TinyFrensBot forward example', 205, {forward_origin:{type:'hidden_user'}});
    assert.equal(outboundAi.length,prior);
    const response = await post('/ask@TinyFrensBot hello token=provider-secret-12345', 206,
      {reply_to_message:{from:{id:6},text:'do not transfer the quote'}});
    assert.equal(response.statusCode,200);
    assert.equal(outboundAi.length,prior+1);
    const transfer = outboundAi.at(-1)!;
    assert.equal(transfer.url, 'https://openrouter.ai/api/v1/chat/completions');
    const data=JSON.parse(transfer.body);
    assert.equal(data.model,'openrouter/free');
    assert.deepEqual(data.provider,{data_collection:'deny'});
    assert.match(data.messages.at(-1).content,/hello token: \[REDACTED\]/);
    assert.doesNotMatch(transfer.body,/provider-secret|TinyFrensBot skip|transfer the quote|ambient old message|DO NOT FORWARD NAME/);
    assert.equal(api.calls.at(-1)?.payload.message_thread_id,88);
    assert.equal(api.calls.at(-1)?.payload.reply_to_message_id,206);
  });

  test('provider failure never replays its prompt and cooldown only affects subsequent messages', async () => {
    const send = (text:string, message_id:number) => webhook({message:{chat:{id:-55,type:'supergroup'},
      from:{id:5},text:'/ask '+text,message_id}});
    const calls=outboundAi.length;
    nextOpenrouterStatus=429;
    await send('gemini first', 207);
    await send('one trip only', 208);
    assert.equal(outboundAi.length,calls+2);
    assert.match(String(api.calls.at(-1)?.payload.text), /AI chat is unavailable/);
    await send('next question', 209);
    await send('skip cooling provider', 210);
    assert.equal(outboundAi.length, calls+4);
    assert.deepEqual(outboundAi.slice(calls).map(x=>x.url.startsWith('https://openrouter.ai')), [false,true,false,false]);
    assert.doesNotMatch(outboundAi.at(-1)!.body,/one trip only/);
    nextOpenrouterStatus=200;
  });

  test('previews exact selected text without Gemini and posts on a same-topic one-shot confirmation', async () => {
    issuePrompt = '';
    createdIssue = null;
    const chat = { id: -30, type: 'supergroup', title: 'Tiny Crew' };
    const message = { chat, message_thread_id: 12 };
    await webhook({ message: { ...message, message_id: 40, text: 'unrelated transcript', from: {id:6} } });
    await webhook({ message: { ...message, message_id: 41, text: '/issue recent', from: {id:5} } });
    assert.match(String(api.calls.at(-1)?.payload.text), /couldn’t identify an issue/);
    const response = await webhook({ message: {
      ...message, message_id: 42, text: '/issue',
      reply_to_message: { ...message, message_id: 39, text: 'Vault is empty after transfer', from: {id:7} },
      from: {id:5},
    } });
    assert.equal(response.statusCode, 200);
    const preview=api.calls.at(-1)?.payload;
    assert.match(String(preview?.text), /Vault is empty after transfer/);
    assert.doesNotMatch(String(preview?.text), /unrelated transcript/);
    assert.equal(preview?.message_thread_id, 12);
    assert.equal(issuePrompt, '');
    assert.equal(createdIssue, null);
    const keyboard=preview?.reply_markup as {inline_keyboard:Array<Array<{callback_data:string}>>};
    const data=keyboard.inline_keyboard[0][0].callback_data;
    const previewId=api.calls.length;
    const tap=(topic:number)=>webhook({callback_query:{
      id:'fixture',from:{id:5},data,
      message:{chat,message_thread_id:topic,message_id:previewId},
    }});
    await tap(13);
    assert.equal(createdIssue,null);
    await tap(12);
    assert.match(String(api.calls.at(-1)?.payload.text), /Opened issue #77/);
    assert.equal(context.repos.telegram.getChatForIssue('dutchiono/TinyFrens', 77), undefined);
    assert.equal(issuePrompt, '');
    assert.ok(createdIssue);
    const post=createdIssue as Record<string,unknown>;
    assert.match(String(post.body), /Vault is empty after transfer/);
    assert.doesNotMatch(String(post.body), /unrelated transcript|-30|Tiny Crew/);
    assert.deepEqual(post.labels,['telegram']);
    createdIssue=null;
    await tap(12);
    assert.equal(createdIssue,null);
  });
  test('issue operator opts in only the originating topic, and disable clears its unposted context',async()=>{
    const chat={id:-333,type:'supergroup',is_forum:true};
    const post=async(text:string,from=5,topic=62,messageId=100+api.calls.length,date=now)=>webhook({message:{
      chat, message_thread_id:topic,is_topic_message:true,message_id:messageId,text,date,from:{id:from},
    }});
    const callback=async(data:string,previewId:number,topic=62,from=5)=>webhook({callback_query:{
      id:'opt-test',data,from:{id:from},
      message:{chat,message_thread_id:topic,is_topic_message:true,message_id:previewId},
    }});
    const buttons=()=>api.calls.at(-1)?.payload.reply_markup as {inline_keyboard:Array<Array<{callback_data:string}>>};
    const flag=()=>context.repos.telegram.getIssueContextTopic('-333',62);
    createdIssue=null;
    await post('/issue enable',6);
    assert.match(String(api.calls.at(-1)?.payload.text),/configured TinyFrens issue operator/);
    assert.equal(flag(),undefined);
    await post('/issue enable');
    assert.match(String(api.calls.at(-1)?.payload.text),/45 minutes.*in memory/);
    const previewId=api.calls.length;
    const data=buttons().inline_keyboard[0][0].callback_data;
    assert.match(data,/^issue:enable:/);
    assert.equal(flag(),undefined);
    await callback(data,previewId,63);
    await callback(data,previewId,62,6);
    assert.equal(flag(),undefined);
    await callback(data,previewId);
    assert.deepEqual(flag(),{enabled:true,changedAt:1000});
    assert.equal(context.repos.telegram.getIssueContextTopic('-333',63),undefined);
    await callback(data,previewId);
    assert.match(String(api.calls.at(-1)?.payload.text),/expired/);
    now=1002;
    await post('old-history symptom: inventory was broken',6,62,500,999);
    await post('other-topic symptom: inventory is broken',6,63,501);
    await post('fresh symptom: inventory crashes',6,62,502);
    await post('/issue',6,62,503);
    const preview=api.calls.at(-1)?.payload;
    assert.match(String(preview?.text),/fresh symptom/);
    assert.doesNotMatch(String(preview?.text),/old-history|other-topic/);
    assert.equal(createdIssue,null);
    const issuePreviewId=api.calls.length;
    const issueButton=buttons().inline_keyboard[0][0].callback_data;
    await post('/issue disable',5,62,504);
    assert.match(String(api.calls.at(-1)?.payload.text),/context and unposted context drafts were cleared/);
    assert.deepEqual(flag(),{enabled:false,changedAt:1002});
    await callback(issueButton,issuePreviewId,62,6);
    assert.equal(createdIssue,null);
    assert.equal(context.config.TELEGRAM_DEPLOY_OWNER_ID,undefined);
  });
});
