import { randomUUID } from 'node:crypto';

type Data = Record<string, unknown>;
type Scope = { chatId: number; threadId: number };
type Pending = Scope & { ownerId: number; previewId: number; expires: number };

const object = (value: unknown): Data => value && typeof value === 'object' ? value as Data : {};
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function messageScope(message: Data): Scope | undefined {
  const chat = object(message.chat);
  if (typeof chat.id !== 'number' || !Number.isSafeInteger(chat.id) || chat.id === 0 ||
      !['private', 'group', 'supergroup'].includes(String(chat.type))) return;
  if (message.message_thread_id !== undefined && !positive(message.message_thread_id)) return;
  return { chatId: chat.id, threadId: positive(message.message_thread_id) ? message.message_thread_id : 0 };
}

export function createTelegramMegaLatest(options: {
  ownerId: string | undefined;
  now: () => number;
  dispatch: () => Promise<void>;
}) {
  const pending = new Map<string, Pending>();
  const ttl = 5 * 60;
  const isOwner = (sender: Data) => positive(sender.id) && sender.is_bot !== true && String(sender.id) === options.ownerId;
  const prune = () => {
    const now = options.now();
    for (const [id, row] of pending) if (row.expires <= now) pending.delete(id);
  };

  return {
    async request(message: Data, send: (scope: Scope, payload: Data) => Promise<number | undefined>): Promise<boolean> {
      const text = typeof message.text === 'string' ? message.text.trim() : '';
      if (!/^\/mega(?:@\w+)?\s+latest\s*$/i.test(text)) return false;
      const scope = messageScope(message);
      if (!scope || !positive(message.message_id)) return true;
      const sender = object(message.from);
      if (message.sender_chat || !isOwner(sender)) {
        await send(scope, { text: 'Only the configured TinyFrens deployment owner can update Mega Cruise.', reply_to_message_id: message.message_id });
        return true;
      }
      prune();
      pending.clear();
      const id = randomUUID();
      const previewId = await send(scope, {
        text: 'Update Mega Cruise from upstream main? This merges the newest upstream commits into the published branch, runs the real typecheck, build, and browser smoke tests, then deploys the update to OpenGame. Because the game is already live, a passing OpenGame review makes the update live automatically.',
        reply_to_message_id: message.message_id,
        reply_markup: { inline_keyboard: [[
          { text: 'Merge, test, and deploy', callback_data: `mega:latest:${id}` },
          { text: 'Cancel', callback_data: `mega:cancel:${id}` },
        ]] },
      });
      if (positive(previewId)) pending.set(id, { ...scope, ownerId: sender.id as number, previewId, expires: options.now() + ttl });
      return true;
    },

    async callback(query: Data, ack: (id: string, text: string, alert?: boolean) => Promise<void>): Promise<boolean> {
      const data = typeof query.data === 'string' ? query.data : '';
      const match = data.match(/^mega:(latest|cancel):([a-f0-9-]{36})$/);
      if (!match) return false;
      const callbackId = typeof query.id === 'string' ? query.id : '';
      const sender = object(query.from);
      const message = object(query.message);
      const scope = messageScope(message);
      prune();
      const row = pending.get(match[2]);
      if (!callbackId || !scope || !row || row.expires <= options.now() ||
          !isOwner(sender) || sender.id !== row.ownerId || message.message_id !== row.previewId ||
          scope.chatId !== row.chatId || scope.threadId !== row.threadId) {
        if (callbackId) await ack(callbackId, 'This Mega Cruise confirmation is no longer available.', true);
        return true;
      }
      pending.delete(match[2]);
      if (match[1] === 'cancel') {
        await ack(callbackId, 'Mega Cruise update cancelled.');
        return true;
      }
      try {
        await options.dispatch();
        await ack(callbackId, 'Mega Cruise update started. Track it in the Mega Cruise GitHub Actions run.', true);
      } catch {
        await ack(callbackId, 'GitHub did not accept the Mega Cruise update. Check the server Actions permission.', true);
      }
      return true;
    },
  };
}
