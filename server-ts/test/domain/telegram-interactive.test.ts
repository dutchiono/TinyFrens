import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createDbConnection } from '../../src/db/connection.js';
import { runMigrations } from '../../src/db/migrations.js';
import {
  adminServerTriage,
  canAccessAdminTools,
  fetchGithubProgress,
  isOwner,
  publicServerStatus,
  redactSecrets,
  renderGithubProgress,
  renderTelegramUpdateBriefing,
  telegramUpdateBriefingRequest,
  telegramHelpText,
  telegramHelpTopicRequest,
} from '../../src/integrations/telegram.js';

describe('Telegram interactive parity', () => {
  test('redacts secrets while preserving normal conversation', () => {
    assert.match(redactSecrets('key 0x' + '4c'.repeat(32)), /\[REDACTED_SECRET\]/);
    assert.match(redactSecrets('token 1234567890:ABCdefGHIJklmnOPQRstuvWxyz123456789'), /\[REDACTED_SECRET\]/);
    assert.match(redactSecrets('use ghp_1234567890abcdefghijklmnopqrstuvwx'), /\[REDACTED_SECRET\]/);
    assert.match(redactSecrets('Key AIzaSyD1234567890abcdefghijklmnopqrstuv'), /\[REDACTED_SECRET\]/);
    assert.match(redactSecrets("SECRET_KEY='my-super-secret-password-12345'"), /\[REDACTED\]/);
    const normal = "Hello TinyFrens! Let's play a game and roll the dice.";
    assert.equal(redactSecrets(normal), normal);
  });

  test('limits server diagnostics to exact private operator', () => {
    const owner = { username: 'dutchiono', id: 1 };
    const user = { username: 'random_user', id: 2 };
    const group = { type: 'supergroup', id: -100 };
    const direct = { type: 'private', id: 1 };
    assert.equal(isOwner(owner, '1'), true);
    assert.equal(isOwner({ username: 'dutchiono', id: 2 }, '1'), false);
    assert.equal(isOwner(user), false);
    assert.equal(canAccessAdminTools(owner, direct, '1'), true);
    assert.equal(canAccessAdminTools(owner, group, '1'), false);
    assert.equal(canAccessAdminTools(user, direct, '1'), false);
    assert.equal(canAccessAdminTools(owner, {...direct,id:9}, '1'), false);
    assert.equal(canAccessAdminTools({...owner,is_bot:true}, direct, '1'), false);
    assert.equal(canAccessAdminTools(owner, direct), false);
  });

  test('fetches, caches, and renders GitHub progress', async () => {
    let calls = 0;
    const fetcher: typeof fetch = async url => {
      calls += 1;
      const value = String(url);
      if (value.includes('/commits?')) {
        return new Response(JSON.stringify([{ sha: '1a2b3c4d', commit: { message: 'Add game mode\nbody', author: { name: 'dutch' } } }]), { status: 200 });
      }
      if (value.includes('/commits/')) {
        return new Response(JSON.stringify({ files: [{ filename: 'web/games.js' }] }), { status: 200 });
      }
      if (value.includes('/pulls')) {
        return new Response(JSON.stringify([{ number: 36, title: 'Telegram moderation', state: 'closed', merged_at: 'today' }]), { status: 200 });
      }
      return new Response(JSON.stringify({ workflow_runs: [{ name: 'Build & Test', conclusion: 'success' }] }), { status: 200 });
    };
    const first = await fetchGithubProgress('owner', 'interactive-test', 'token', fetcher, () => 1000);
    const second = await fetchGithubProgress('owner', 'interactive-test', 'token', fetcher, () => 1030);
    assert.equal(calls, 4);
    assert.deepEqual(second, first);
    const [text, keyboard] = renderGithubProgress(first);
    assert.match(text, /1a2b3c4/);
    assert.match(text, /#36/);
    assert.match(text, /✅ Merged/);
    assert.match(text, /🟢 Pass/);
    assert.equal(keyboard.inline_keyboard[0][0].callback_data, 'gh:refresh');
  });

  test('recognizes update briefings, preserves the requested mention, and filters old activity', () => {
    const request = telegramUpdateBriefingRequest(
      '@TinyFrensBot say hi to @LIMI7LESS and fill them in on everything weve done in the last 24 hrs',
      'TinyFrensBot'
    );
    assert.deepEqual(request, { target: '@LIMI7LESS', hours: 24 });
    assert.equal(telegramUpdateBriefingRequest('@TinyFrensBot say hi to @friend'), null);
    assert.deepEqual(telegramUpdateBriefingRequest('@TinyFrensBot what is new?'), { target: null, hours: 24 });

    const text = renderTelegramUpdateBriefing({
      ok: true,
      commits: [
        {
          sha: 'new1234',
          msg: 'Add group scrap runs',
          author: 'dutch',
          timestamp: 99_000,
          files: ['server-ts/src/routes/telegram.ts', 'server-ts/src/db/schema.ts'],
          areas: ['telegram', 'backend'],
        },
        {
          sha: 'dc12345',
          msg: 'Add Discord command parity',
          author: 'dutch',
          timestamp: 99_100,
          files: ['server-ts/src/routes/discord.ts'],
          areas: ['discord'],
        },
        { sha: 'old1234', msg: 'Old change', author: 'dutch', timestamp: 1_000 },
      ],
      prs: [{ num: 98, title: 'Quiet Telegram scrap runs', state: 'open', merged: false, timestamp: 99_500 }],
      runs: [{ name: 'Build', conclusion: 'success', timestamp: 99_900 }],
    }, '@LIMI7LESS', 'TinyFrens', 24, 100_000);
    assert.match(text, /^Hey @LIMI7LESS/);
    assert.match(text, /🌐 Website/);
    assert.match(text, /No verified code changes/);
    assert.match(text, /🤖 Telegram/);
    assert.match(text, /💬 Discord/);
    assert.match(text, /Add Discord command parity/);
    assert.match(text, /⚙️ Backend/);
    assert.match(text, /PR #98/);
    assert.match(text, /Add group scrap runs/);
    assert.match(text, /bot commands/);
    assert.doesNotMatch(text, /Old change/);
    assert.match(text, /Build: success/);
    assert.match(text, /“live” is only reported after deployment verification/);
  });

  test('recognizes deterministic command and conversational help topics', () => {
    assert.equal(telegramHelpTopicRequest('/help'), 'all');
    assert.equal(telegramHelpTopicRequest('/gamehelp@TinyFrensBot'), 'game');
    assert.equal(telegramHelpTopicRequest('@TinyFrensBot help me link and sync my NFT slots'), 'show');
    assert.equal(telegramHelpTopicRequest('people are talking about the game'), null);
    assert.match(telegramHelpText('game'), /one shared card/);
    assert.match(telegramHelpText('all'), /second warning mutes for 10 minutes/);
  });

  test('renders public status and private admin triage', () => {
    const db = createDbConnection(':memory:');
    runMigrations(db);
    const [status,keyboard]=publicServerStatus(1000,true);
    assert.match(status,/1970-01-01 00:16:40 UTC/);
    assert.match(status,/Local relay health: passed/);
    assert.match(status,/Game site: not checked/);
    assert.equal(keyboard.inline_keyboard[0][1].url,'https://tinyfrens.lol/web/');
    assert.doesNotMatch(status,/dutchiono|active rooms|systems operational/i);
    assert.match(publicServerStatus(1000,false)[0],/Local relay health: did not pass/);
    const triage = adminServerTriage(db,7300);
    assert.match(triage,/TinyFrens Host & Server Triage/);
    assert.match(triage,/Process Uptime:<\/b> 2h 1m/);
    assert.doesNotMatch(triage,/all checks passing|active rooms|zero-leak/i);
    db.close();
  });
});
