import { canAccessAdminTools } from './telegram.js';

type RecordValue = Record<string, unknown>;
const fields = (raw: unknown): RecordValue => raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as RecordValue : {};

export function telegramOwnerSetup(
  update: unknown,
  config: { auth: boolean; botHandle: string; ownerId?: string;
    configuration: () => { geminiKeyLoaded: boolean; geminiModelAccepted: boolean; openrouterKeyLoaded: boolean } }
): { handled: false } | { handled: true; message?: RecordValue } {
  const m = fields(fields(update).message);
  const text = typeof m.text === 'string' ? m.text.trim() : '';
  const command = /^\/setup(?:@([a-z0-9_]+))?(?=\s|$)/i.exec(text);
  if (!command) return { handled: false };
  if (!config.auth || (command[1] && command[1].toLowerCase() !== config.botHandle.toLowerCase()) ||
      m.sender_chat || m.forward_origin || m.forward_from || m.forward_from_chat || m.is_automatic_forward ||
      !canAccessAdminTools(m.from, m.chat, config.ownerId)) return { handled: true };

  const chat_id = fields(m.chat).id;
  if (text.slice(command[0].length).trim()) {
    return { handled: true, message: {
      chat_id,
      text: 'Never paste keys into Telegram. If you already sent a key, revoke it at the provider and save its replacement in Gateway. Use /setup without arguments.',
    } };
  }
  const state = (loaded: boolean) => loaded ? 'Configured locally' : 'Not configured';
  const { geminiKeyLoaded, geminiModelAccepted, openrouterKeyLoaded } = config.configuration();
  const gemini = geminiKeyLoaded && !geminiModelAccepted ? 'Key loaded; model rejected by local validation' : state(geminiKeyLoaded);
  return { handled: true, message: {
    chat_id,
    text: [
      'TinyFrensBot setup',
      'Gemini: ' + gemini,
      'OpenRouter: ' + state(openrouterKeyLoaded),
      '',
      'This reads local configuration only. It does not check provider responses, quotas, or which service is answering.',
      'Create keys on the provider site and keep them in Gateway or your server secret store. Never paste keys here. Cline and Freepi are personal tools, not shared bot connections.',
    ].join('\n'),
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [
      [{ text: 'Gemini key page', url: 'https://aistudio.google.com/api-keys' },
       { text: 'OpenRouter key page', url: 'https://openrouter.ai/settings/keys' }],
      [{ text: 'Open Gateway', url: 'https://trygateway.sh/app' }],
    ] },
  } };
}
