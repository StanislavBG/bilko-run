import { afterEach, describe, expect, it, vi } from 'vitest';
import { callGemini, GeminiError, parseJsonResponse, ParseError, runRubric } from '../server/ai-tool-kit.js';

const okBody = (text: string) => ({ candidates: [{ content: { parts: [{ text }] } }] });
const okRes = (text = '{"a":1}') => new Response(JSON.stringify(okBody(text)), { status: 200 });

afterEach(() => { vi.unstubAllGlobals(); });

describe('parseJsonResponse', () => {
  it('parses a markdown-fenced block', () => {
    expect(parseJsonResponse('```json\n{"x": 2}\n```')).toEqual({ x: 2 });
  });
  it('normalizes smart quotes', () => {
    expect(parseJsonResponse('{“x”: “y”}')).toEqual({ x: 'y' });
  });
  it('throws ParseError on non-JSON', () => {
    expect(() => parseJsonResponse('not json at all')).toThrow(ParseError);
  });
});

describe('callGemini', () => {
  it('sends the key only in the x-goog-api-key header', async () => {
    const fetchMock = vi.fn(async () => okRes());
    vi.stubGlobal('fetch', fetchMock);
    await callGemini({ apiKey: 'SECRET_KEY_123', prompt: 'hi' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).not.toContain('SECRET_KEY_123');
    expect(url).toContain('gemini-flash-latest');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('SECRET_KEY_123');
  });

  it('retries once on 503 then resolves', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(okRes());
    vi.stubGlobal('fetch', fetchMock);
    const r = await callGemini({ apiKey: 'k', prompt: 'p' });
    expect(r.candidates[0].content.parts[0].text).toBe('{"a":1}');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 400', async () => {
    const fetchMock = vi.fn(async () => new Response('bad', { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
    const err = await callGemini({ apiKey: 'k', prompt: 'p' }).catch((e) => e);
    expect(err).toBeInstanceOf(GeminiError);
    expect(err.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up after two network failures', async () => {
    const fetchMock = vi.fn(async () => { throw new TypeError('fetch failed'); });
    vi.stubGlobal('fetch', fetchMock);
    const err = await callGemini({ apiKey: 'k', prompt: 'p' }).catch((e) => e);
    expect(err).toBeInstanceOf(GeminiError);
    expect(err.message).toBe('Gemini returned an invalid response.');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('runRubric', () => {
  it('sends responseSchema and returns map(parsed)', async () => {
    const fetchMock = vi.fn(async () => okRes('{"score": 7}'));
    vi.stubGlobal('fetch', fetchMock);
    const schema = { type: 'object', properties: { score: { type: 'number' } } };
    const res = await runRubric({
      apiKey: 'k',
      input: 'x',
      rubric: { prompt: (i) => `rate ${String(i)}`, schema, map: (raw) => (raw as { score: number }).score * 2 },
    });
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.generationConfig.responseSchema).toEqual(schema);
    expect(res.scores).toBe(14);
    expect(res.raw).toEqual({ score: 7 });
  });
});
