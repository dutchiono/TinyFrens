import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTelegramMegaLatest } from '../../src/domain/telegram-mega-latest.js';

const owner = 969561894;
const message = (from = owner) => ({
  message_id: 41,
  message_thread_id: 23,
  chat: { id: -1007, type: 'supergroup' },
  from: { id: from, is_bot: false },
  text: '/mega latest',
});

test('owner confirmation dispatches the Mega Cruise workflow once', async () => {
  let now = 1000;
  let dispatches = 0;
  const sent: Record<string, unknown>[] = [];
  const acknowledgements: unknown[][] = [];
  const latest = createTelegramMegaLatest({
    ownerId: String(owner),
    now: () => now,
    dispatch: async () => { dispatches += 1; },
  });

  assert.equal(await latest.request(message(), async (_scope, payload) => {
    sent.push(payload);
    return 77;
  }), true);
  assert.equal(dispatches, 0);
  assert.match(String(sent[0].text), /makes the update live automatically/);
  const keyboard = sent[0].reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
  const callbackData = keyboard.inline_keyboard[0][0].callback_data;

  const query = {
    id: 'callback-1',
    data: callbackData,
    from: { id: owner, is_bot: false },
    message: { message_id: 77, message_thread_id: 23, chat: { id: -1007, type: 'supergroup' } },
  };
  assert.equal(await latest.callback(query, async (...args) => { acknowledgements.push(args); }), true);
  assert.equal(dispatches, 1);
  assert.match(String(acknowledgements[0][1]), /update started/);

  await latest.callback(query, async (...args) => { acknowledgements.push(args); });
  assert.equal(dispatches, 1);
  assert.match(String(acknowledgements[1][1]), /no longer available/);
  now += 1;
});

test('non-owner cannot request or confirm an update', async () => {
  let dispatches = 0;
  const replies: string[] = [];
  const latest = createTelegramMegaLatest({
    ownerId: String(owner),
    now: () => 1000,
    dispatch: async () => { dispatches += 1; },
  });
  assert.equal(await latest.request(message(22), async (_scope, payload) => {
    replies.push(String(payload.text));
    return 88;
  }), true);
  assert.match(replies[0], /Only the configured/);
  assert.equal(dispatches, 0);
});

test('confirmation expires without dispatching', async () => {
  let now = 1000;
  let callbackData = '';
  let dispatches = 0;
  const latest = createTelegramMegaLatest({
    ownerId: String(owner),
    now: () => now,
    dispatch: async () => { dispatches += 1; },
  });
  await latest.request(message(), async (_scope, payload) => {
    const keyboard = payload.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
    callbackData = keyboard.inline_keyboard[0][0].callback_data;
    return 77;
  });
  now += 301;
  const notes: string[] = [];
  await latest.callback({
    id: 'callback-2', data: callbackData, from: { id: owner, is_bot: false },
    message: { message_id: 77, message_thread_id: 23, chat: { id: -1007, type: 'supergroup' } },
  }, async (_id, text) => { notes.push(text); });
  assert.equal(dispatches, 0);
  assert.match(notes[0], /no longer available/);
});
