// Inlined Gemini helpers: callGemini, parseJsonResponse, runRubric.

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_MODEL = 'gemini-flash-latest';
const DEFAULT_TIMEOUT_MS = 30_000;

/** Why a retry cannot help: the account has no credit, or Google refuses the key or model. */
export type GeminiOutageReason = 'no_credit' | 'refused';

/** Plain rate limits (429) and bad requests (400) are not outages, so they return undefined. */
function outageReason(status: number, detail: string): GeminiOutageReason | undefined {
  if (status === 402 || /credits?\b.{0,20}\bdepleted/i.test(detail)) return 'no_credit';
  if (status === 401 || status === 403 || status === 404) return 'refused';
  if (status === 400 && /API_KEY_INVALID|API key (not valid|expired|not found)/i.test(detail)) return 'refused';
  return undefined;
}

export class GeminiError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly retriable?: boolean,
    public readonly reason?: GeminiOutageReason,
  ) {
    super(message);
    this.name = 'GeminiError';
  }
}

export interface GeminiOptions {
  apiKey: string;
  model?: string;
  prompt: string;
  system?: string;
  schema?: object;
  temperature?: number;
  timeoutMs?: number;
  onLog?: (msg: string) => void;
  signal?: AbortSignal;
}

export interface GeminiPart {
  text: string;
}

export interface GeminiContent {
  parts: GeminiPart[];
  role?: string;
}

export interface GeminiCandidate {
  content: GeminiContent;
  finishReason?: string;
}

export interface GeminiResponse {
  candidates: GeminiCandidate[];
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

type AttemptResult =
  | { ok: true; data: GeminiResponse }
  | { ok: false; retriable: boolean; status?: number; reason?: GeminiOutageReason; err?: unknown };

export async function callGemini(opts: GeminiOptions): Promise<GeminiResponse> {
  const model = opts.model ?? DEFAULT_MODEL;
  const url = `${GEMINI_API_BASE}/models/${model}:generateContent`;
  const log = opts.onLog ?? (() => {});

  const body: Record<string, unknown> = {
    contents: [{ parts: [{ text: opts.prompt }] }],
  };
  if (opts.system) {
    body.systemInstruction = { parts: [{ text: opts.system }] };
  }

  const genConfig: Record<string, unknown> = {};
  if (opts.schema) {
    genConfig.responseMimeType = 'application/json';
    genConfig.responseSchema = opts.schema;
  }
  if (opts.temperature != null) {
    genConfig.temperature = opts.temperature;
  }
  if (Object.keys(genConfig).length > 0) {
    body.generationConfig = genConfig;
  }

  const bodyJson = JSON.stringify(body);

  async function attempt(timeoutMs: number, parentSignal?: AbortSignal): Promise<AttemptResult> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);

    // Propagate parent cancellation
    parentSignal?.addEventListener('abort', () => ctrl.abort(), { once: true });

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': opts.apiKey,
        },
        body: bodyJson,
        signal: ctrl.signal,
      });

      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        log(`[callGemini] API error ${res.status}: ${detail.slice(0, 200)}`);
        const reason = outageReason(res.status, detail);
        return { ok: false, retriable: !reason && (res.status >= 500 || res.status === 429), status: res.status, reason };
      }

      let data: GeminiResponse;
      try {
        data = await res.json() as GeminiResponse;
      } catch {
        return { ok: false, retriable: false };
      }

      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text === undefined && data?.candidates?.[0]?.content?.parts?.length === 0) {
        // Structured output with empty parts is unusual — still return data
      }
      return { ok: true, data };
    } catch (err: unknown) {
      const e = err as { name?: string; code?: string; message?: string };
      const retriable =
        e?.name === 'AbortError' ||
        e?.code === 'ECONNRESET' ||
        e?.code === 'ETIMEDOUT' ||
        (typeof e?.message === 'string' && e.message.includes('fetch'));
      return { ok: false, retriable, err };
    } finally {
      clearTimeout(timer);
    }
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let result = await attempt(timeoutMs, opts.signal);

  if (!result.ok && result.retriable) {
    log('[callGemini] First attempt failed, retrying once');
    result = await attempt(Math.round(timeoutMs * 0.75), opts.signal);
  }

  if (result.ok) return result.data;

  if ('status' in result && typeof result.status === 'number') {
    throw new GeminiError(
      `Gemini API error (${result.status}). Please try again.`,
      result.status,
      false,
      result.reason,
    );
  }
  throw new GeminiError('Gemini returned an invalid response.');
}

export class ParseError extends Error {
  constructor(message: string, public readonly raw: string) {
    super(message);
    this.name = 'ParseError';
  }
}

// Normalize Unicode smart quotes and apostrophes to ASCII equivalents so
// JSON.parse doesn't choke on them (Gemini occasionally emits curly quotes).
function normalizeQuotes(s: string): string {
  return s
    .replace(/[‘’‚‛′‵]/g, "'")
    .replace(/[“”„‟″‶]/g, '"');
}

// Strip a leading ```json … ``` or ``` … ``` fence if present, then trim.
function stripFence(s: string): string {
  const fenced = s.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/);
  if (fenced) return fenced[1].trim();
  // Inline fence (no newline after opening backticks)
  const inline = s.match(/^```(?:json)?([\s\S]*?)```\s*$/);
  if (inline) return inline[1].trim();
  return s;
}

// Extract the first {...} or [...] block, allowing trailing prose.
function extractJsonBlock(s: string): string | null {
  // Try object first, then array
  for (const pattern of [/\{[\s\S]*\}/, /\[[\s\S]*\]/]) {
    const m = s.match(pattern);
    if (m) return m[0];
  }
  return null;
}

function tryParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/**
 * Parse a JSON response from Gemini.
 *
 * Handles: markdown-fenced blocks, smart/curly quotes, trailing prose,
 * and bare text that IS valid JSON. Optionally validates against a Zod
 * schema if provided.
 *
 * @param raw - The raw text from Gemini
 * @param schema - Optional Zod schema. If provided, the parsed value is
 *   passed through `schema.parse()` which will throw ZodError on mismatch.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseJsonResponse<T = any>(raw: string, schema?: { parse(v: unknown): T }): T {
  const normalized = normalizeQuotes(raw.trim());

  // Pass 1: try as-is
  let parsed = tryParse(normalized);

  // Pass 2: strip fence, try again
  if (parsed === undefined) {
    const stripped = stripFence(normalized);
    parsed = tryParse(stripped);

    // Pass 3: extract first JSON block (handles trailing prose)
    if (parsed === undefined) {
      const block = extractJsonBlock(stripped);
      if (block) parsed = tryParse(block);
    }
  }

  if (parsed === undefined) {
    throw new ParseError('Could not parse JSON from response.', raw);
  }

  if (schema) {
    return schema.parse(parsed);
  }
  return parsed as T;
}


export interface Rubric<T> {
  /** Build the Gemini prompt from the input. */
  prompt: (input: unknown) => string;
  /** JSON Schema passed to Gemini for structured output. */
  schema: object;
  /** Map the parsed Gemini output to your typed scores. */
  map: (raw: unknown) => T;
  /** Optional system prompt. */
  system?: string;
}

export interface RubricResult<T> {
  scores: T;
  raw: unknown;
  durationMs: number;
}

export type RubricMapper<TIn, TOut> = (raw: TIn) => TOut;

export async function runRubric<T>(opts: {
  apiKey: string;
  rubric: Rubric<T>;
  input: unknown;
  model?: string;
  onLog?: (msg: string) => void;
}): Promise<RubricResult<T>> {
  const start = Date.now();

  const response = await callGemini({
    apiKey: opts.apiKey,
    model: opts.model,
    prompt: opts.rubric.prompt(opts.input),
    system: opts.rubric.system,
    schema: opts.rubric.schema,
    onLog: opts.onLog,
  });

  const text = response.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
  const parsed = parseJsonResponse(text);

  return {
    scores: opts.rubric.map(parsed),
    raw: parsed,
    durationMs: Date.now() - start,
  };
}
