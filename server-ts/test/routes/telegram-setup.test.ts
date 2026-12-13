import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { createAppContext } from '../../src/context.js';
import { createDbConnection } from '../../src/db/connection.js';
import { runMigrations } from '../../src/db/migrations.js';
import type { TelegramBotApi } from '../../src/integrations/telegram-api.js';

const owner = { id: 101, username: 'renamed-owner' };
const dm = { id: owner.id, type: 'private' };
const group = { id: -999, type: 'supergroup' };
const secret = 'fixture-hook-secret';
const key = 'fake-local-provider-key';
const pasted = 'fake-pasted-credential-never-echo';
type Options = { auth?: boolean; setupOwner?: boolean; failDelivery?: boolean; model?: string };
async function fixture({ auth = true, setupOwner = true, failDelivery = false, model = 'gemini-test' }: Options = {}) {
  const db = createDbConnection(':memory:');
  runMigrations(db);
  const calls: Array<{method: string; payload: Record<string, unknown>}> = [];
  const telegramApi: TelegramBotApi = { async call(method, payload) {
    calls.push({ method, payload });
    if (failDelivery) throw new Error(key);
    return { status: 200, data: { ok: true, result: {} } };
  } };
  const context = createAppContext(loadConfig({
    TELEGRAM_BOT_TOKEN: 'fixture-bot-token',
    TELEGRAM_BOT_USERNAME: 'TinyFrensBot',
    ...(auth ? { TELEGRAM_WEBHOOK_SECRET: secret } : {}),
    ...(setupOwner ? { TELEGRAM_DEPLOY_OWNER_ID: '101' } : {}),
    TELEGRAM_ISSUE_OPERATOR_ID: '102',
    GEMINI_API_KEY: key,
    GEMINI_MODEL: model,
  }), db, { telegramApi, now: () => 1000 });
  const app = await buildApp({ context });
  await app.ready();
  let messages = 0;
  const inject = (text: string, from = owner, chat = dm, extra: Record<string,unknown> = {}, signed = true) =>
    app.inject({ method: 'POST', url: '/api/telegram/webhook',
      headers: signed ? { 'x-telegram-bot-api-secret-token': secret } : {},
      payload: { message: { text, from, chat, message_id: ++messages, ...extra } },
    });
  const close = async () => { await context.telegramModeration.stop(); await app.close(); };
  return { calls, inject, close, context };
}

test('private /setup requires authentic webhook and owner ID, not username, reporter, group or forwarded content', async t => {
  const f = await fixture();
  t.after(f.close);
  assert.equal((await f.inject('/setup', owner, dm, {}, false)).statusCode, 403);
  await f.inject('/setup', { id: 102, username: owner.username }, { id: 102, type: 'private' });
  await f.inject('/setup', owner, { id: 102, type: 'private' });
  await f.inject('/setup', owner, group);
  await f.inject('/setup@OtherBot', owner, dm);
  await f.inject('/setup', owner, dm, { from: { ...owner, is_bot: true } });
  await f.inject('/setup', owner, dm, { sender_chat: group });
  await f.inject('/setup', owner, dm, { forward_origin: { type: 'hidden_user' } });
  assert.deepEqual(f.calls, []);
  await f.inject('/setup@TinyFrensBot');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].method, 'sendMessage');
  const msg = f.calls[0].payload;
  assert.equal(msg.chat_id, owner.id);
  assert.match(String(msg.text), /Gemini: Configured locally/);
  assert.match(String(msg.text), /OpenRouter: Not configured/);
  assert.match(String(msg.text), /does not check provider responses/);
  assert.doesNotMatch(JSON.stringify(msg), /fake-local-provider-key|fixture-bot-token|fixture-hook-secret/);
  assert.doesNotMatch(String(msg.text), /verified|live routing|working now/i);
});

test('command arguments never enter a reply, lookback, moderation or AI', async t => {
  const f = await fixture();
  t.after(f.close);
  let seen = 0;
  f.context.telegramModeration.handleUpdate = async () => { seen++; return false; };
  await f.inject('/setup ' + pasted);
  await f.inject('/setup ' + pasted, owner, group);
  assert.equal(seen, 0);
  assert.equal(f.calls.length, 1);
  assert.match(String(f.calls[0].payload.text), /revoke it/);
  assert.doesNotMatch(JSON.stringify(f.calls[0].payload), /fake-pasted-credential|reply_to_message_id|reply_parameters/);
});

test('missing guard silently disables setup, and a transport error cannot leak a credential', async t => {
  for (const o of [{ auth: false }, { setupOwner: false }]) {
    const f = await fixture(o);
    t.after(f.close);
    assert.equal((await f.inject('/setup')).statusCode, 200);
    assert.equal(f.calls.length, 0);
  }
  const f = await fixture({ failDelivery: true });
  t.after(f.close);
  const r = await f.inject('/setup');
  assert.equal(r.statusCode, 502);
  assert.deepEqual(r.json(), { error: 'Setup reply temporarily unavailable' });
  assert.doesNotMatch(r.body, /fake-local-provider-key/);
});

test('a configured key with a locally rejected model is not counted as configured', async t => {
  const f = await fixture({ model: 'gemini-3.5-flash-lite' });
  t.after(f.close);
  await f.inject('/setup');
  assert.match(String(f.calls[0].payload.text), /Gemini: Key loaded; model rejected by local validation/);
  assert.doesNotMatch(String(f.calls[0].payload.text), /gemini-3\.5-flash-lite|fake-local-provider-key/);
});
