export function isTelegramDeployOwner(sender: Record<string, unknown>, ownerId: string | undefined): boolean {
  return Boolean(ownerId && String(sender.id ?? '') === ownerId);
}

import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppContext } from '../context.js';
import { validateTelegramInitData } from '../crypto/signatures.js';
import {
  classify,
  directLinkRequest,
  adminServerTriage,
  canAccessAdminTools,
  fetchGithubProgress,
  linkCode,
  publicServerStatus,
  renderGithubProgress,
  renderTelegramUpdateBriefing,
  replyMarkup,
  telegramHelpText,
  telegramHelpTopicRequest,
  telegramUpdateBriefingRequest,
  TG_API,
} from '../integrations/telegram.js';
import { createTelegramAi, telegramAiPrompt } from '../integrations/telegram-ai.js';
import { telegramOwnerSetup } from '../integrations/telegram-setup.js';
import { createFrenRelayHost, type FrenRelayHostOptions } from '../integrations/telegram-fren-relay.js';
import { AccountLinkRequiredError, readAccountProfile, telegramPet } from '../domain/account.js';
import { createTelegramIssueWorkflow } from '../domain/telegram-issue-workflow.js';
import { createTelegramMegaLatest } from '../domain/telegram-mega-latest.js';
import { isMegaCruiseIssueTopic, MEGA_CRUISE_REPO, parseMegaCruiseIssueTopics, verifyMegaCruiseIssueAdmin } from '../domain/telegram-mega-issue.js';
import { createIssue, dispatchWorkflow, filterLabels, labelsFromEnv, listLabels, parseRepo, responseSummary } from '../integrations/github.js';
import { requestSync, startCommunityLink } from '../domain/device-sync.js';
import { readLocalRelayHealth } from './health.js';
import { sendTelegramCompanion } from '../domain/telegram-companion.js';
import { joinEnergyPoweredScrapRun, scrapEnergyError, scrapEnergyStatus } from '../domain/scrap-energy.js';
import {
  expireStaleScrapRun,
  craftSignalBooster,
  getOpenScrapRun,
  renderScrapCard,
  renderScrapInventory,
  renderScrapScoreboard,
  resolveScrapRun,
  setScrapMessageId,
  startScrapRun,
} from '../domain/telegram-scrap.js';

function isAnonymousGroupSender(
  message: Record<string, unknown>,
  sender: Record<string, unknown>
): boolean {
  return Boolean(message.sender_chat) || String(sender.id || '') === '1087968824';
}

function telegramAccountError(
  error: unknown,
  message: Record<string, unknown>,
  sender: Record<string, unknown>,
  fallback: string
): string {
  if (error instanceof AccountLinkRequiredError && isAnonymousGroupSender(message, sender)) {
    return 'Telegram hid your personal account because you posted as an anonymous admin. Turn off “Remain Anonymous” for this command, or use the game buttons, so TinyFrens receives your linked Telegram user ID.';
  }
  return error instanceof Error ? error.message : fallback;
}

async function callTelegramApi(
  method: string,
  payload: Record<string, unknown>,
  botToken: string
): Promise<void> {
  try {
    await fetch(`${TG_API}/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // Best-effort network call
  }
}

export function registerTelegramRoutes(app: FastifyInstance, context: AppContext, frenRelay?:FrenRelayHostOptions): void {
  const statusCard=()=>publicServerStatus(context.now(),readLocalRelayHealth(context));
  const botHandle=(context.config.TELEGRAM_BOT_USERNAME||'TinyFrensBot').replace(/^@/,'').toLowerCase();
  const frenHost=frenRelay?createFrenRelayHost(frenRelay,{
    api:context.telegramApi,token:context.config.TELEGRAM_BOT_TOKEN??'',
    secret:context.config.TELEGRAM_WEBHOOK_SECRET??'',
    handle:context.config.TELEGRAM_BOT_USERNAME||'TinyFrensBot',
    ownerId:context.config.TELEGRAM_DEPLOY_OWNER_ID,now:()=>context.now(),
    warn:()=>app.log.warn('Fren relay handling did not complete'),
  }):undefined;
  const scrapCardPublications = new Map<string, Promise<boolean>>();
  const miniapp = context.config.TELEGRAM_MINIAPP_URL.split('#', 1)[0];
  const deepLink = context.config.TELEGRAM_MINIAPP_DEEP_LINK || 'https://t.me/TinyFrensBot?startapp=party';

  const answerAi = createTelegramAi({
    geminiKey: context.config.GEMINI_API_KEY || context.config.GOOGLE_API_KEY,
    geminiModel: context.config.GEMINI_MODEL,
    openrouterKey: context.config.TELEGRAM_OPENROUTER_API_KEY,
    now: () => context.now() * 1000,
  });

  const megaTopics=parseMegaCruiseIssueTopics(context.config.TELEGRAM_MEGA_CRUISE_ISSUE_TOPICS);
  const isMega=(where:{chatId:number;threadId:number})=>isMegaCruiseIssueTopic(megaTopics,where);
  const issueWorkflow=createTelegramIssueWorkflow({
    now:context.now,
    ownerId:context.config.TELEGRAM_ISSUE_OPERATOR_ID??context.config.TELEGRAM_DEPLOY_OWNER_ID,
    reporterIds:context.config.TELEGRAM_ISSUE_REPORTER_IDS.split(',').map(value=>value.trim()).filter(Boolean),
    handle:context.config.TELEGRAM_BOT_USERNAME,
    repo:()=>context.config.GITHUB_REPO.toLowerCase()===MEGA_CRUISE_REPO?undefined:context.config.GITHUB_REPO,
    routedIssue:where=>isMega(where)?{alias:'mega-cruise',repo:MEGA_CRUISE_REPO}:undefined,
    async checkRoutedReporter(where,userId){
      try{context.rateLimiter.limit(`tg-mega-issue-auth:${where.chatId}:${userId}`,15,60,context.now());}
      catch{return false;}
      return verifyMegaCruiseIssueAdmin({
        api:context.telegramApi,token:context.config.TELEGRAM_BOT_TOKEN??'',topics:megaTopics,where,userId,
      });
    },
    canPublish:where=>isMega(where)?Boolean(context.config.TELEGRAM_MEGA_CRUISE_ISSUES_TOKEN):
      Boolean(context.config.GITHUB_TOKEN||(context.config.GITHUB_APP_ID&&context.config.GITHUB_APP_PRIVATE_KEY_PATH&&context.config.GITHUB_APP_INSTALLATION_ID)),
    topicSetting:where=>context.repos.telegram.getIssueContextTopic(String(where.chatId),where.threadId),
    saveTopicSetting:(where,enabled,changedAt)=>context.repos.telegram.setIssueContextTopic(String(where.chatId),where.threadId,enabled,changedAt),
    useContext:where=>context.config.TELEGRAM_ISSUE_CONTEXT_TOPICS
      .split(',').map(value=>value.trim()).includes(`${where.chatId}:${where.threadId}`),
    rate:chatId=>context.rateLimiter.limit(`tg-issue:${chatId}`,5,3600,context.now()),
    async publish(draft,loc){
      const [owner,repo]=parseRepo(draft.repo);
      const mega=isMega(loc);
      if(mega!==(draft.repo===MEGA_CRUISE_REPO))return;
      const token=mega?context.config.TELEGRAM_MEGA_CRUISE_ISSUES_TOKEN:await context.githubAuth.token(owner,repo);
      if(!token)return;
      const noRedirect:typeof fetch=(url,init)=>fetch(url,{...init,redirect:'error'});
      const labels=mega?[]:filterLabels(labelsFromEnv(context.config.GITHUB_ISSUE_LABELS),await listLabels(owner,repo,token,noRedirect));
      const created=await createIssue(owner,repo,token,draft.title,draft.body,labels,noRedirect);
      const result=responseSummary(created.data,created.status,owner,repo);
      if(!result.ok||created.status!==201)return;
      try{if(loc.threadId===0)context.repos.telegram.linkChatToIssue(result.repo,result.number,String(loc.chatId));}
      catch{app.log.warn('Telegram issue notification mapping could not be saved');}
      return result.number;
    },
  });
  const issueIo=(token:string)=>({
    async send(scope:{chatId:number;threadId:number},payload:Record<string,unknown>){
      try{
        const sent=await context.telegramApi.call('sendMessage',{
          chat_id:scope.chatId,...(scope.threadId>0?{message_thread_id:scope.threadId}:{}),...payload,
          link_preview_options:{is_disabled:true},
        },token);
        const result=sent.data?.result;
        if(sent.status===200&&sent.data?.ok===true&&result&&typeof result==='object'){
          const id=(result as Record<string,unknown>).message_id;
          return typeof id==='number'?id:undefined;
        }
      }catch{/* Delivery failure does not risk publishing a hidden draft. */}
    },
    async ack(id:string,text:string){
      try{await context.telegramApi.call('answerCallbackQuery',{callback_query_id:id,text},token);}
      catch{/* The one-shot decision is still respected. */}
    },
  });

  const megaLatest=createTelegramMegaLatest({
    ownerId:context.config.TELEGRAM_DEPLOY_OWNER_ID,
    now:context.now,
    async dispatch(){
      const githubToken=await context.githubAuth.token('dutchiono','mega-cruise');
      if(!githubToken)throw new Error('Mega Cruise Actions access is not configured');
      await dispatchWorkflow('dutchiono','mega-cruise','tinyfrens-latest.yml','main',
        {confirmation:'mega-latest'},githubToken);
    },
  });

  app.post('/api/telegram/auth', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const token = context.config.TELEGRAM_BOT_TOKEN;
      if (!token) {
        return reply.status(503).send({ error: 'Telegram bot is not configured' });
      }

      const body = (request.body || {}) as Record<string, unknown>;
      const initData = String(body.initData || '');
      const data = validateTelegramInitData(initData, token, 86400, context.now());
      const user = data.user;
      if (!user || !user.id) {
        return reply.status(400).send({ error: 'No Telegram user in initData' });
      }

      const pet = telegramPet(context, user as unknown as Record<string, unknown>, true);
      const profile = readAccountProfile(context, pet.id);

      return reply.status(200).send({
        id: pet.id,
        token: pet.token,
        code: pet.code,
        chat: data.chat,
        chatInstance: data.chat_instance,
        startParam: data.start_param,
        profile,
      });
    } catch (e) {
      return reply.status(e instanceof AccountLinkRequiredError ? 409 : 400).send({
        error: (e as Error).message || 'Telegram sign-in failed',
        linkRequired: e instanceof AccountLinkRequiredError,
      });
    }
  });

  app.post('/api/telegram/webhook', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const token = context.config.TELEGRAM_BOT_TOKEN;
      if (!token) {
        return reply.status(503).send({ error: 'Telegram support is unavailable' });
      }

      const secret = context.config.TELEGRAM_WEBHOOK_SECRET;
      if (secret) {
        const headerSecret = request.headers['x-telegram-bot-api-secret-token'];
        if (headerSecret !== secret) {
          reply.header('Content-Type', 'text/plain; charset=utf-8');
          return reply.status(403).send('Telegram webhook secret did not match');
        }
      }

      const update = request.body;
      if (!update || typeof update !== 'object') {
        return reply.status(200).send({ ok: true });
      }

      let moderationChecked=false;
      if (secret && frenHost?.admits(update)) {
        moderationChecked=true;
        if (await context.telegramModeration.handleUpdate(update) || await frenHost.offer(update)) {
          return reply.status(200).send({ ok: true });
        }
      }
      const setup = telegramOwnerSetup(update, {
        auth: Boolean(secret),
        botHandle,
        ownerId: context.config.TELEGRAM_DEPLOY_OWNER_ID,
        configuration: () => ({
          geminiKeyLoaded: Boolean((context.config.GEMINI_API_KEY || context.config.GOOGLE_API_KEY)?.trim()),
          geminiModelAccepted: /^[a-z0-9-]{1,100}$/i.test(context.config.GEMINI_MODEL),
          openrouterKeyLoaded: Boolean(context.config.TELEGRAM_OPENROUTER_API_KEY?.trim()),
        }),
      });
      if (setup.handled) {
        if (setup.message) {
          try { context.rateLimiter.limit('tg-owner-setup', 12, 60, context.now()); }
          catch { return reply.status(200).send({ ok: true }); }
          try { await context.telegramApi.call('sendMessage', setup.message, token); }
          catch { return reply.status(502).send({ error: 'Setup reply temporarily unavailable' }); }
        }
        return reply.status(200).send({ ok: true });
      }

      if (!moderationChecked && await context.telegramModeration.handleUpdate(update)) {
        return reply.status(200).send({ ok: true });
      }

      const [kind, chatId, chat] = classify(update, context.config.TELEGRAM_BOT_USERNAME);

      const syncCode = linkCode(update);
      if (syncCode && chatId !== null && chatId !== undefined) {
        if (!secret) {
          return reply.status(503).send({ error: 'Telegram webhook secret is required' });
        }
        const msg = (update as Record<string, unknown>).message as Record<string, unknown> | undefined;
        const sender = (msg?.from && typeof msg.from === 'object') ? (msg.from as Record<string, unknown>) : {};
        const pet = telegramPet(context, sender, false, true);
        const username = sender.username ? String(sender.username) : '';
        const label = username ? `Telegram @${username}` : 'Telegram Mini App';
        requestSync(context, pet.id, syncCode, label);

        const miniapp = context.config.TELEGRAM_MINIAPP_URL;
        await callTelegramApi(
          'sendMessage',
          {
            chat_id: chatId,
            text: 'Link requested. Approve it on the TinyFrens device that made the code, then open TinyFrens here.',
            reply_markup: replyMarkup(`${miniapp}#settings`, '🐾 Open linked account', true),
          },
          token
        );
        return reply.status(200).send({ ok: true });
      }

      if (directLinkRequest(update) && chatId !== null && chatId !== undefined) {
        if (!secret) return reply.status(503).send({ error: 'Telegram webhook secret is required' });
        const msg = (update as Record<string, unknown>).message as Record<string, unknown> | undefined;
        const sender = (msg?.from && typeof msg.from === 'object') ? (msg.from as Record<string, unknown>) : {};
        if (String(chat?.type || '') !== 'private') {
          try {
            telegramPet(context, sender);
            await context.telegramApi.call('sendMessage', {
              chat_id: chatId,
              text: 'Your Telegram account is linked and available in this chat. Use /game, /inventory, /scoreboard, or /show.',
            }, token);
          } catch (error) {
            if (!(error instanceof AccountLinkRequiredError)) throw error;
            const anonymous = isAnonymousGroupSender(msg || {}, sender);
            await context.telegramApi.call('sendMessage', {
              chat_id: chatId,
              text: anonymous
                ? telegramAccountError(error, msg || {}, sender, 'Telegram account unavailable.')
                : 'This Telegram account is not linked yet. For privacy, link it in a DM with @TinyFrensBot.',
              reply_markup: anonymous
                ? undefined
                : replyMarkup('https://t.me/TinyFrensBot?start=link', 'Open private link', false),
            }, token);
          }
          return reply.status(200).send({ ok: true });
        }

        try {
          telegramPet(context, sender);
          await context.telegramApi.call('sendMessage', {
            chat_id: chatId,
            text: 'Telegram is already linked to your TinyFrens account.',
            reply_markup: replyMarkup(`${miniapp}#account`, '🐾 Open TinyFrens', true),
          }, token);
        } catch (error) {
          if (!(error instanceof AccountLinkRequiredError)) throw error;
          const pet = telegramPet(context, sender, false, true);
          const username = sender.username ? `@${String(sender.username)}` : String(sender.first_name || 'Telegram');
          const link = startCommunityLink(context, pet.id, 'telegram', `Telegram ${username}`);
          const url = new URL(miniapp);
          url.searchParams.set('community-link', link.token);
          url.hash = 'account';
          await context.telegramApi.call('sendMessage', {
            chat_id: chatId,
            text: 'Open this on the device where you already use TinyFrens, then confirm the link. It expires in 10 minutes.',
            reply_markup: replyMarkup(url.toString(), 'Link my TinyFrens account', false),
          }, token);
        }
        return reply.status(200).send({ ok: true });
      }

      if (kind === 'callback_query') {
        const cq = (update as Record<string, unknown>).callback_query as Record<string, unknown>;
        const cqId = cq.id as string | undefined;
        const data = String(cq.data || '');
        const cqMsg = (cq.message && typeof cq.message === 'object') ? (cq.message as Record<string, unknown>) : {};
        const cqSender = (cq.from && typeof cq.from === 'object') ? (cq.from as Record<string, unknown>) : {};
        const cqChat = (cqMsg.chat && typeof cqMsg.chat === 'object') ? (cqMsg.chat as Record<string, unknown>) : chat;
        const cqChatId = cqChat?.id ?? chatId;
        const cqMsgId = cqMsg.message_id as number | undefined;

        if(data.startsWith('mega:')){
          await megaLatest.callback(cq,async(id,text,show_alert=false)=>{
            await context.telegramApi.call('answerCallbackQuery',{callback_query_id:id,text,show_alert},token);
          });
          return reply.status(200).send({ok:true});
        }

        if(data.startsWith('issue:')){
          if(!secret)return reply.status(503).send({error:'Telegram webhook secret is required'});
          await issueWorkflow.callback(cq,issueIo(token));
          return reply.status(200).send({ok:true});
        }

        if (data.startsWith('g:')) {
          if (cqId) {
            await context.telegramApi.call('answerCallbackQuery', {
              callback_query_id: cqId,
              text: 'This version has ended. Start the new group game with /game.',
              show_alert: true,
            }, token);
          }
          if (cqChatId && cqMsgId) {
            await context.telegramApi.call('editMessageText', {
              chat_id: cqChatId,
              message_id: cqMsgId,
              text: '🎮 <b>TinyFrens Group Game</b>\n\nThis card has retired. Send /game in the group to start a new run.',
              parse_mode: 'HTML',
              reply_markup: { inline_keyboard: [] },
            }, token);
          }
          return reply.status(200).send({ ok: true });
        } else if (data === 'game:new') {
          const senderUid = String(cqSender.id || '0');
          const now = Math.floor(context.now());
          if (cqChatId) expireStaleScrapRun(context.db, String(cqChatId), now);
          const existing = cqChatId ? getOpenScrapRun(context.db, String(cqChatId)) : undefined;
          if (!cqChatId || !cqMsgId) {
            if (cqId) {
              await context.telegramApi.call('answerCallbackQuery', {
                callback_query_id: cqId,
                text: 'Start the next run from the group.',
                show_alert: true,
              }, token);
            }
            return reply.status(200).send({ ok: true });
          }
          if (existing && existing.run.message_id !== cqMsgId) {
            if (cqId) {
              await context.telegramApi.call('answerCallbackQuery', {
                callback_query_id: cqId,
                text: 'A scrap run is already open. Use /game to find it.',
                show_alert: true,
              }, token);
            }
            return reply.status(200).send({ ok: true });
          }
          const started = existing
            ? { state: existing, created: false }
            : startScrapRun(
                context.db,
                String(cqChatId),
                senderUid,
                String(cqSender.first_name || cqSender.username || 'Fren'),
                now,
                context.random()
              );
          if (started.created) setScrapMessageId(context.db, started.state.run.id, cqMsgId);
          const [scrapText, scrapKeyboard] = renderScrapCard(started.state, now);
          await context.telegramApi.call('editMessageText', {
            chat_id: cqChatId,
            message_id: cqMsgId,
            text: scrapText,
            parse_mode: 'HTML',
            reply_markup: scrapKeyboard,
          }, token);
          if (cqId) {
            await context.telegramApi.call('answerCallbackQuery', {
              callback_query_id: cqId,
              text: started.created ? 'New scrap run opened.' : 'Scrap run refreshed.',
            }, token);
          }
          return reply.status(200).send({ ok: true });
        } else if (data.startsWith('game:') || data.startsWith('scrap:')) {
          const parts = data.split(':');
          const runId = parts[1] || '';
          const action = parts[2] || '';
          const senderUid = String(cqSender.id || '');
          const senderName = String(cqSender.first_name || cqSender.username || 'Fren');
          const now = Math.floor(context.now());
          if (cqChatId) expireStaleScrapRun(context.db, String(cqChatId), now);
          let linkedPetId = '';
          if (action === 'join') {
            try {
              linkedPetId = telegramPet(context, cqSender).id;
            } catch (error) {
              if (cqId) {
                await context.telegramApi.call('answerCallbackQuery', {
                  callback_query_id: cqId,
                  text: error instanceof Error ? error.message : 'Link Telegram to TinyFrens before joining.',
                  show_alert: true,
                }, token);
              }
              return reply.status(200).send({ ok: true });
            }
          }
          let result;
          try {
            result = action === 'join'
              ? await joinEnergyPoweredScrapRun(context, {
                  runId, userId: senderUid, petId: linkedPetId, displayName: senderName, now,
                })
              : action === 'safe' || action === 'deep' || action === 'resolve'
              ? resolveScrapRun(
                  context.db,
                  runId,
                  senderUid,
                  action === 'deep' ? 'deep' : 'safe',
                  now,
                  context.random(),
                  (petId, credits, scrapRunId) => {
                    context.economy.grant(petId, credits, 'telegram-scrap', 'scrap-run', scrapRunId);
                  }
                )
              : { ok: false as const, reason: 'missing' as const };
          } catch (error) {
            if (cqId) {
              await context.telegramApi.call('answerCallbackQuery', {
                callback_query_id: cqId,
                text: scrapEnergyError(error),
                show_alert: true,
              }, token);
            }
            return reply.status(200).send({ ok: true });
          }

          let toast = 'That scrap run is no longer available.';
          let showAlert = false;
          if (!result.ok) {
            if (result.reason === 'full') toast = 'That crew is full.';
            if (result.reason === 'not-member') toast = 'Join the crew before resolving its run.';
            showAlert = true;
          } else {
            toast = action === 'join'
              ? (result.changed ? 'You joined the crew.' : 'You are already in this crew.')
              : (result.changed ? 'The crew found scrap!' : 'This run is already complete.');
            if (cqChatId && cqMsgId) {
              const [scrapText, scrapKeyboard] = renderScrapCard(result.state, now);
              await context.telegramApi.call('editMessageText', {
                chat_id: cqChatId,
                message_id: cqMsgId,
                text: scrapText,
                parse_mode: 'HTML',
                reply_markup: scrapKeyboard,
              }, token);
            }
          }
          if (cqId) {
            await context.telegramApi.call('answerCallbackQuery', {
              callback_query_id: cqId,
              text: toast,
              show_alert: showAlert,
            }, token);
          }
          return reply.status(200).send({ ok: true });
        } else if (data === 'gh:refresh') {
          const repoStr = context.config.GITHUB_REPO || 'dutchiono/TinyFrens';
          const [ownerPart, repoPart] = repoStr.includes('/') ? repoStr.split('/', 2) : ['dutchiono', 'TinyFrens'];
          const progress = await fetchGithubProgress(ownerPart, repoPart, await context.githubAuth.token(ownerPart, repoPart));
          const [ghText, ghKb] = renderGithubProgress(progress, repoPart);
          if (cqId) {
            await callTelegramApi(
              'answerCallbackQuery',
              { callback_query_id: cqId, text: 'Refreshed latest development progress.' },
              token
            );
          }
          if (cqChatId && cqMsgId) {
            await callTelegramApi(
              'editMessageText',
              {
                chat_id: cqChatId,
                message_id: cqMsgId,
                text: ghText,
                parse_mode: 'HTML',
                reply_markup: ghKb,
              },
              token
            );
          }
          return reply.status(200).send({ ok: true });
        } else if(data==='status:refresh'){
          if(!secret)return reply.status(503).send({error:'Telegram webhook secret is required'});
          if(cqId&&typeof cqChatId==='number'&&Number.isSafeInteger(cqChatId)&&cqChatId!==0&&
              typeof cqMsgId==='number'&&Number.isSafeInteger(cqMsgId)&&cqMsgId>0){
            const [text,reply_markup]=statusCard();
            try{
              const edited=await context.telegramApi.call('editMessageText',
                {chat_id:cqChatId,message_id:cqMsgId,text,reply_markup,link_preview_options:{is_disabled:true}},token);
              const same=edited.status===400&&String(edited.data?.description??'').toLowerCase().includes('message is not modified');
              const note=edited.status===200&&edited.data?.ok===true?'Updated local relay check.':same?'Already current.':'Could not update this card. Send /status for a fresh check.';
              await context.telegramApi.call('answerCallbackQuery',{callback_query_id:cqId,text:note},token);
            }catch{/* Do not claim a refresh if Telegram didn't confirm the edit. */}
          }
          return reply.status(200).send({ok:true});
        }

        if (cqId) {
          await callTelegramApi('answerCallbackQuery', { callback_query_id: cqId }, token);
        }
        return reply.status(200).send({ ok: true });
      }

      const message = (update as Record<string, unknown>).message;
      if (message && typeof message === 'object') {
        const telegramMessage = message as Record<string, unknown>;
        if (await context.telegramModeration.handleManagement(
          telegramMessage,
          chat
        )) {
          return reply.status(200).send({ ok: true });
        }
        const text = String(telegramMessage.text || '');
        const sender = telegramMessage.from && typeof telegramMessage.from === 'object'
          ? telegramMessage.from as Record<string, unknown>
          : {};
        const messageId = telegramMessage.message_id;
        const sendCommand = async (payload: Record<string, unknown>) => {
          if (messageId) payload.reply_to_message_id = messageId;
          await context.telegramApi.call('sendMessage', payload, token);
        };

        if(await megaLatest.request(telegramMessage,async(scope,payload)=>{
          const sent=await context.telegramApi.call('sendMessage',{
            chat_id:scope.chatId,...(scope.threadId>0?{message_thread_id:scope.threadId}:{}),...payload,
            link_preview_options:{is_disabled:true},
          },token);
          const result=sent.data?.result;
          if(sent.status===200&&sent.data?.ok===true&&result&&typeof result==='object'){
            const id=(result as Record<string,unknown>).message_id;
            return typeof id==='number'?id:undefined;
          }
        }))return reply.status(200).send({ok:true});

        // Built-in commands must work even if the AI provider is unavailable.
        if (/^\/myid(?:@\w+)?\s*$/i.test(text) && chatId !== null && chatId !== undefined) {
          const userId = String(sender.id || '');
          if (!/^\d+$/.test(userId)) return reply.status(200).send({ ok: true });
          const isPrivate = chat?.type === 'private';
          await sendCommand({
            chat_id: chatId,
            text: isPrivate
              ? `Your Telegram user ID: <code>${userId}</code>\n\nCopy that number into the TinyFrens deployment-owner configuration. It is not a password.`
              : 'For your privacy, DM @TinyFrensBot and send /myid there. Your ID will not be posted in this group.',
            parse_mode: 'HTML',
          });
          return reply.status(200).send({ ok: true });
        }

        const requestedHelp = telegramHelpTopicRequest(text, context.config.TELEGRAM_BOT_USERNAME);
        if (requestedHelp && /^\/(?:help|gamehelp|showhelp)(?:@\w+)?\s*$/i.test(text) && chatId !== null && chatId !== undefined) {
          const isPrivate = chat?.type === 'private';
          await sendCommand({
            chat_id: chatId,
            parse_mode: 'HTML',
            text: telegramHelpText(requestedHelp),
            reply_markup: replyMarkup(isPrivate ? `${miniapp}#pet` : deepLink, '🐾 Open TinyFrens', isPrivate),
          });
          return reply.status(200).send({ ok: true });
        }

        const deployNotify = text.match(/^\/deploynotify(?:@\w+)?(?:\s+(off))?\s*$/i);
        if (deployNotify && chatId !== null && chatId !== undefined) {
          const ownerId = context.config.TELEGRAM_DEPLOY_OWNER_ID;
          const username = String(sender.username || '').toLowerCase().replace(/^@/, '');
          const authorized = isTelegramDeployOwner(sender, ownerId);
          let responseText: string;
          if (!authorized) {
            responseText = 'This Telegram account cannot manage deployment notifications.';
          } else if (!['private', 'group', 'supergroup'].includes(String(chat?.type || ''))) {
            responseText = 'Deployment notifications can only be registered in a DM or group.';
          } else if (deployNotify[1]) {
            context.repos.telegram.unsubscribeDeployNotifications(String(chatId), Math.floor(context.now()));
            responseText = 'Website deployment notifications are off for this chat.';
          } else {
            context.repos.telegram.subscribeDeployNotifications(String(chatId), username || ownerId || '', Math.floor(context.now()));
            responseText = `I'll notify this ${chat?.type === 'private' ? 'DM' : 'group'} after a website revision is verified live. Use /deploynotify off to stop notifications.`;
          }
          await sendCommand({ chat_id: chatId, text: responseText });
          return reply.status(200).send({ ok: true });
        }

        const show = text.match(/^\/show(?:@\w+)?(?:\s+([1-5]))?\s*$/i);
        if (show && chatId !== null && chatId !== undefined) {
          if (!secret) return reply.status(503).send({ error: 'Telegram webhook secret is required' });
          const isPrivate = chat?.type === 'private';
          try {
            const pet = telegramPet(context, sender);
            await sendTelegramCompanion(context, chatId, pet.id, Number(show[1] || 1), token, isPrivate);
          } catch (error) {
            await sendCommand({
              chat_id: chatId,
              text: telegramAccountError(error, telegramMessage, sender, 'TinyFrens could not verify that NFT right now'),
              reply_markup: replyMarkup(isPrivate ? `${miniapp}#pet` : deepLink, '🐾 Open TinyFrens', isPrivate),
            });
          }
          return reply.status(200).send({ ok: true });
        }

        if (/^\/(?:scoreboard|inventory|craft)(?:@\w+)?\s*$/i.test(text) && chatId !== null && chatId !== undefined) {
          const command = text.match(/^\/(scoreboard|inventory|craft)/i)?.[1]?.toLowerCase();
          try {
            const pet = telegramPet(context, sender);
            const now = Math.floor(context.now());
            let responseText: string;
            if (command === 'scoreboard') {
              responseText = renderScrapScoreboard(context.db, now, pet.id);
            } else if (command === 'inventory') {
              const energy = await scrapEnergyStatus(context, pet.id);
              responseText = renderScrapInventory(context.db, pet.id, {
                totalMilli: energy.status.totalMilli,
                costMilli: energy.costMilli,
                waitSeconds: energy.waitSeconds,
              });
            } else {
              responseText = craftSignalBooster(context.db, pet.id, now)
                ? '🛠 <b>Signal Booster crafted.</b> Your next Deep scan consumes it and cannot miss.'
                : 'You need 3 Rusted Gear and 2 Copper Coil to craft a Signal Booster.';
            }
            await sendCommand({ chat_id: chatId, text: responseText, parse_mode: 'HTML' });
          } catch (error) {
            await sendCommand({
              chat_id: chatId,
              text: telegramAccountError(error, telegramMessage, sender, 'Link Telegram to use Scrap inventory.'),
            });
          }
          return reply.status(200).send({ ok: true });
        }

        const isGroupChat = chat?.type === 'group' || chat?.type === 'supergroup';
        if (/^\/(?:scrap|pet|play)(?:@\w+)?\s*$/i.test(text) && chatId !== null && chatId !== undefined) {
          await sendCommand({ chat_id: chatId, text: 'Use /game — it is the one TinyFrens group game.' });
          return reply.status(200).send({ ok: true });
        }

        if (/^\/game(?:@\w+)?\s*$/i.test(text) && chatId !== null && chatId !== undefined) {
          if (!isGroupChat) {
            await sendCommand({ chat_id: chatId, text: 'Add TinyFrensBot to a group, then send /game there to start a run.' });
            return reply.status(200).send({ ok: true });
          }
          const cid = String(chatId);
          const uid = String(sender.id || '0');
          const now = Math.floor(context.now());
          expireStaleScrapRun(context.db, cid, now);
          const existing = getOpenScrapRun(context.db, cid);
          const started = existing
            ? { state: existing, created: false }
            : startScrapRun(
                context.db,
                cid,
                uid,
                String(sender.first_name || sender.username || 'Fren'),
                now,
                context.random()
              );
          const [scrapText, scrapKeyboard] = renderScrapCard(started.state, now);
          const previousCardId = started.state.run.message_id;
          let publication = scrapCardPublications.get(started.state.run.id);
          if (!publication) {
            const task = (async () => {
              let failure = 'Telegram API request failed';
              try {
                let visible = false;
                if (!started.created && previousCardId) {
                  const edited = await context.telegramApi.call('editMessageText', {
                    chat_id: chatId,
                    message_id: previousCardId,
                    text: scrapText,
                    parse_mode: 'HTML',
                    reply_markup: scrapKeyboard,
                  }, token);
                  const description = String(edited.data?.description || '');
                  visible = (edited.status < 400 && edited.data?.ok === true) ||
                    /message is not modified/i.test(description);
                }
                if (!visible) {
                  const sent = await context.telegramApi.call('sendMessage', {
                    chat_id: chatId,
                    text: scrapText,
                    parse_mode: 'HTML',
                    reply_markup: scrapKeyboard,
                  }, token);
                  const result = sent.data?.result;
                  const sentMessageId = result && typeof result === 'object'
                    ? Number((result as Record<string, unknown>).message_id)
                    : 0;
                  visible = sent.status < 400 && sent.data?.ok === true && sentMessageId > 0;
                  if (!visible) {
                    failure = String(sent.data?.description || `Telegram returned HTTP ${sent.status}`);
                    app.log.warn({
                      telegramMethod: 'sendMessage',
                      status: sent.status,
                      description: String(sent.data?.description || ''),
                    }, 'Telegram rejected a Scrap Run card');
                  } else {
                    setScrapMessageId(context.db, started.state.run.id, sentMessageId);
                    if (previousCardId && previousCardId !== sentMessageId) {
                      await context.telegramApi.call('deleteMessage', {
                        chat_id: chatId,
                        message_id: previousCardId,
                      }, token);
                    }
                  }
                }
                if (!visible) {
                  void context.operationalAlerts.report(
                    'http:POST:/api/telegram/webhook',
                    `/game could not publish its Scrap Run card in chat ${cid}`,
                    `${failure}. Telegram will retry automatically.`
                  );
                }
                return visible;
              } catch (error) {
                app.log.error({ err: error, runId: started.state.run.id }, 'Telegram Scrap Run delivery failed');
                void context.operationalAlerts.report(
                  'http:POST:/api/telegram/webhook',
                  `/game could not publish its Scrap Run card in chat ${cid}`,
                  `${error instanceof Error ? error.message : failure}. Telegram will retry automatically.`
                );
                return false;
              }
            })();
            publication = task.finally(() => scrapCardPublications.delete(started.state.run.id));
            scrapCardPublications.set(started.state.run.id, publication);
          }
          const cardVisible = await publication;
          if (!cardVisible) {
            return reply.status(502).send({ error: 'Telegram did not accept the Scrap Run card' });
          }
          if (messageId) {
            try {
              await context.telegramApi.call('deleteMessage', {
                chat_id: chatId,
                message_id: messageId,
              }, token);
            } catch {
              // Cleanup is optional; the scrap run remains playable if Telegram rejects deletion.
            }
          }
          return reply.status(200).send({ ok: true });
        }

        if (/^\/(?:progress|github|work)(?:@\w+)?\s*$/i.test(text) && chatId !== null && chatId !== undefined) {
          const repoStr = context.config.GITHUB_REPO || 'dutchiono/TinyFrens';
          const [ownerPart, repoPart] = repoStr.includes('/') ? repoStr.split('/', 2) : ['dutchiono', 'TinyFrens'];
          const progress = await fetchGithubProgress(ownerPart, repoPart, await context.githubAuth.token(ownerPart, repoPart));
          const [progressText, progressKeyboard] = renderGithubProgress(progress, repoPart);
          await sendCommand({
            chat_id: chatId,
            text: progressText,
            parse_mode: 'HTML',
            reply_markup: progressKeyboard,
          });
          return reply.status(200).send({ ok: true });
        }

        const statusCommand=text.match(/^\/status(?:@(\w+))?(?:\s+refresh)?\s*$/i);
        if(statusCommand&&typeof chatId==='number'&&Number.isSafeInteger(chatId)&&chatId!==0){
          if(statusCommand[1]&&statusCommand[1].toLowerCase()!==botHandle)return reply.status(200).send({ok:true});
          if(!secret)return reply.status(503).send({error:'Telegram webhook secret is required'});
          const [statusText,statusKeyboard]=statusCard();
          const topic=telegramMessage.message_thread_id;
          await sendCommand({
            chat_id:chatId,...(typeof topic==='number'&&Number.isSafeInteger(topic)&&topic>0?{message_thread_id:topic}:{}),
            text:statusText,reply_markup:statusKeyboard,link_preview_options:{is_disabled:true},
          });
          return reply.status(200).send({ok:true});
        }

        if (/^\/(?:admin|server|triage)(?:@\w+)?\s*$/i.test(text) && chatId !== null && chatId !== undefined) {
          if(!secret)return reply.status(503).send({error:'Telegram webhook secret is required'});
          const officer=context.config.TELEGRAM_DEPLOY_OWNER_ID??context.config.TELEGRAM_ISSUE_OPERATOR_ID;
          if(telegramMessage.sender_chat||!canAccessAdminTools(sender,chat,officer)){
            await sendCommand({
              chat_id: chatId,
              text: 'Access Denied: Server diagnostics are available only in the configured operator’s private chat.',
            });
            return reply.status(200).send({ ok: true });
          }
          await sendCommand({
            chat_id: chatId,
            text: adminServerTriage(context.db, Math.floor(context.now() - context.startTime)),
            parse_mode: 'HTML',
          });
          return reply.status(200).send({ ok: true });
        }

        if (await context.telegramModeration.handleContent(
          telegramMessage,
          chat
        )) {
          return reply.status(200).send({ ok: true });
        }

        if ((kind === 'message' || kind === 'mention') && chatId !== null && chatId !== undefined) {
          if(secret)issueWorkflow.remember(telegramMessage);
        }

        if (kind === 'start' && chatId !== null && chatId !== undefined) {
          const startPayload = text.split(/\s+/, 2)[1]?.trim().toLowerCase() || '';
          const intro = startPayload === 'link'
            ? 'Copy a sync code from TinyFrens Settings, then send /link CODE here. Approve the request on the device that made the code.'
            : 'Bring your NFTs into TinyFrens. Open the Mini App below. If you already use TinyFrens elsewhere, link this Telegram account from Settings.';
          await context.telegramApi.call('sendMessage', { chat_id: chatId, text: intro }, token);
          await context.telegramApi.call('sendMessage', {
            chat_id: chatId,
            text: 'Ready when you are.',
            reply_markup: replyMarkup(`${miniapp}${startPayload === 'link' ? '#settings' : '#pet'}`),
          }, token);
          return reply.status(200).send({ ok: true });
        }

        if (kind === 'issue' && chatId !== null && chatId !== undefined) {
          if(!secret)return reply.status(503).send({error:'Telegram webhook secret is required'});
          await issueWorkflow.draft(telegramMessage,issueIo(token));
          return reply.status(200).send({ok:true});
        }

        const aiPrompt = telegramAiPrompt(text, botHandle);
        if ((kind === 'mention' || aiPrompt !== null) && chatId !== null && chatId !== undefined) {
          context.rateLimiter.limit(`tg-mention:${String(chatId)}`, 30, 3600, context.now());
          let answer: string;
          const briefing = telegramUpdateBriefingRequest(text, context.config.TELEGRAM_BOT_USERNAME);
          const helpTopic = telegramHelpTopicRequest(text, context.config.TELEGRAM_BOT_USERNAME);
          if (helpTopic) {
            answer = telegramHelpText(helpTopic);
          } else if (briefing) {
            const repoStr = context.config.GITHUB_REPO || 'dutchiono/TinyFrens';
            const [ownerPart, repoPart] = repoStr.includes('/') ? repoStr.split('/', 2) : ['dutchiono', 'TinyFrens'];
            const progress = await fetchGithubProgress(
              ownerPart,
              repoPart,
              await context.githubAuth.token(ownerPart, repoPart),
              fetch,
              context.now
            );
            answer = renderTelegramUpdateBriefing(
              progress,
              briefing.target,
              repoPart,
              briefing.hours,
              Math.floor(context.now())
            );
          } else {
            if (aiPrompt === null || sender.is_bot || telegramMessage.sender_chat || telegramMessage.forward_origin ||
                telegramMessage.forward_from || telegramMessage.forward_from_chat || telegramMessage.is_automatic_forward) {
              return reply.status(200).send({ ok: true });
            }
            if (!secret) return reply.status(503).send({error:'Telegram webhook secret is required'});
            answer = aiPrompt
              ? (await answerAi(aiPrompt) ?? 'AI chat is unavailable right now. /help, /game, /show, and /status still work.')
              : 'Use /ask followed by your question. Only that message is sent to an AI provider.';
          }
          await sendCommand({
            chat_id: chatId,
            text: answer,
            ...(typeof telegramMessage.message_thread_id === 'number'
              && Number.isSafeInteger(telegramMessage.message_thread_id)
              && telegramMessage.message_thread_id > 0 ? { message_thread_id: telegramMessage.message_thread_id } : {}),
            ...(helpTopic ? { parse_mode: 'HTML' } : {}),
          });
          return reply.status(200).send({ ok: true });
        }
      }

      if (kind === 'added' && chatId !== null && chatId !== undefined) {
        const title = String(chat?.title || 'this chat');
        await context.telegramApi.call('sendMessage', {
          chat_id: chatId,
          text: `TinyFrens is ready in ${title}. Open it to bring an NFT into the room, then use /show to post your selected companion.`,
          reply_markup: replyMarkup(deepLink, '🐾 Open TinyFrens', false),
        }, token);
      }

      return reply.status(200).send({ ok: true });
    } catch (e) {
      return reply.status(400).send({ error: (e as Error).message });
    }
  });
}
