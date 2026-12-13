import { redactSecrets } from './telegram.js';

const OPENROUTER = 'https://openrouter.ai/api/v1/chat/completions';
const SYSTEM = 'You are TinyFrensBot. Answer this one message briefly in plain text. Never echo secrets or claim you took an external action.';
type Provider = 'gemini' | 'openrouter';

function clean(text: string, max: number): string {
  return redactSecrets(text)
    .replace(/\b(?:AQ\.[a-z0-9_-]{20,}|sk-or-v1-[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|sk-[a-z0-9_-]{20,})\b/gi, '[REDACTED]')
    .replace(/\bBearer\s+[a-z0-9._~-]{12,}/gi, 'Bearer [REDACTED]')
    .replace(/\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi, '[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0,max);
}

export function telegramAiPrompt(text: string, botHandle: string): string | null {
  if (!/^[a-z0-9_]+$/i.test(botHandle)) return null;
  const mention = new RegExp('(?<![\\w@])@' + botHandle + '(?![\\w.])', 'gi');
  const command = text.trim().match(/^\/ask(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (command) {
    if (command[1] && command[1].toLowerCase() !== botHandle.toLowerCase()) return null;
    return clean((command[2] ?? '').replace(mention, ' '), 800);
  }
  if (/^\s*\//.test(text) || !mention.test(text)) return null;
  return clean(text.replace(mention, ' '), 800);
}

export function createTelegramAi(options: { geminiKey?: string; geminiModel: string; openrouterKey?: string;
  now?: () => number; fetcher?: typeof fetch }) {
  const model = options.geminiModel;
  const keys = {
    gemini: /^[a-z0-9-]{1,100}$/i.test(model) ? options.geminiKey?.trim() : undefined,
    openrouter: options.openrouterKey?.trim(),
  };
  const available = (['gemini','openrouter'] as const).filter(provider => keys[provider]);
  const cooldown = new Map<Provider, number>();
  const now = options.now ?? Date.now;
  let next = 0;
  return async (text: string): Promise<string | null> => {
    const safePrompt = clean(text, 800);
    if (!safePrompt || !available.length) return null;
    let provider: Provider | undefined;
    for (let count = 0; count < available.length; count++) {
      const candidate = available[next];
      next = (next + 1) % available.length;
      if ((cooldown.get(candidate) ?? 0) <= now()) { provider = candidate; break; }
    }
    if (!provider) return null;
    const key = keys[provider];
    const gemini = provider === 'gemini';
    try {
      const result = await (options.fetcher ?? globalThis.fetch)(gemini
        ? 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent' : OPENROUTER, {
        method:'POST', redirect:'error', signal:AbortSignal.timeout(12_000),
        headers: gemini ? {'Content-Type':'application/json','x-goog-api-key':key!}
          : {'Content-Type':'application/json', Authorization:'Bearer ' + key},
        body: JSON.stringify(gemini ? {
          systemInstruction:{parts:[{text:SYSTEM}]}, contents:[{role:'user',parts:[{text:safePrompt}]}],
          generationConfig:{maxOutputTokens:220},
        } : {
          model:'openrouter/free', provider:{data_collection:'deny'}, messages:[{role:'system',content:SYSTEM},{role:'user',content:safePrompt}],
          max_tokens:220,
        }),
      });
      if (!result.ok) {
        const wait = result.headers.get('retry-after')?.trim() ?? '';
        const seconds = /^\d+$/.test(wait) ? Number(wait) * 1000 : /^\w{3}, .* GMT$/.test(wait) ? Date.parse(wait) - now() : NaN;
        const base = [401,402,403,404].includes(result.status) ? 600_000 : 60_000;
        cooldown.set(provider, now() + (Number.isFinite(seconds) ? Math.max(base,seconds) : base));
        void result.body?.cancel().catch(() => {});
        return null;
      }
      const raw:unknown = await result.json();
      const data = raw && typeof raw === 'object' ? raw as {
        candidates?: Array<{content?: {parts?: Array<{thought?:boolean;text?:unknown}>}}>;
        choices?: Array<{message?: {content?:unknown}}>;
      } : undefined;
      const parts = data?.candidates?.[0]?.content?.parts;
      const answer = gemini
        ? (Array.isArray(parts) ? parts.filter(part => part?.thought !== true && typeof part?.text === 'string')
          .map(part=>part.text).join(' ') : '')
        : data?.choices?.[0]?.message?.content;
      if (typeof answer === 'string' && answer.trim()) return clean(answer, 1000) || null;
      cooldown.set(provider, now() + 60_000);
      return null;
    } catch {
      cooldown.set(provider, now() + 60_000);
      return null;
    }
  };
}
