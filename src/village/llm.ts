import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export type Llm = { model: string; keyFrom: string; json: <T>(system: string, user: string) => Promise<T> };

const NAMES = ['OPENAI_API_KEY', 'OPENAI_MODEL', 'OPENAI_BASE_URL'] as const;

/** Settings from PUMASI_ENV_FILE or .env in the project folder, otherwise from the environment. The file wins, so an
 * old machine-wide key cannot silently replace the one the project was given. */
export function readSettings(env: NodeJS.ProcessEnv = process.env): Record<(typeof NAMES)[number], string | undefined> & { keyFrom: string } {
  const named = env.PUMASI_ENV_FILE?.trim();
  const file = named || fileURLToPath(new URL('../../.env', import.meta.url));
  const fromFile: Record<string, string> = {};
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Z_0-9]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (match) fromFile[match[1]] = match[2].replace(/^(["'])(.*)\1$/, '$2');
    }
  }
  const settings = Object.fromEntries(NAMES.map(name => [name, fromFile[name] || env[name]?.trim() || undefined])) as
    Record<(typeof NAMES)[number], string | undefined>;
  const keyFrom = fromFile.OPENAI_API_KEY ? (named ? 'the file in PUMASI_ENV_FILE' : '.env') : 'the environment variable OPENAI_API_KEY';
  return { ...settings, keyFrom };
}

/** The language model the agents think with, or undefined when there is no key. The key is never shown or stored. */
export function openLlm({ env = process.env, fetch: transport = globalThis.fetch, timeoutMs = 25_000 } = {}): Llm | undefined {
  const { OPENAI_API_KEY: key, OPENAI_MODEL, OPENAI_BASE_URL, keyFrom } = readSettings(env);
  if (!key || env.PUMASI_NO_LLM) return undefined;
  const model = OPENAI_MODEL ?? 'gpt-5.4-mini';
  const url = `${(OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, '')}/chat/completions`;
  return {
    model,
    keyFrom,
    async json<T>(system: string, user: string): Promise<T> {
      const response = await transport(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model,
          store: false,
          response_format: { type: 'json_object' },
          messages: [{ role: 'system', content: `${system}\nAnswer with one JSON object and nothing else.` }, { role: 'user', content: user }],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`the model answered with status ${response.status}`);
      const body = await response.json() as { choices?: { message?: { content?: string } }[] };
      return JSON.parse(body.choices?.[0]?.message?.content ?? '') as T;
    },
  };
}
