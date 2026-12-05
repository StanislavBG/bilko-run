// @vitest-environment node
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('../server/services/page-fetch.js', async (orig) => {
  const real = await orig<typeof import('../server/services/page-fetch.js')>();
  return { ...real, fetchPageBounded: vi.fn() };
});

import { roastPage } from '../server/services/page-roast-engine.js';
import { fetchPageBounded } from '../server/services/page-fetch.js';

const section = (score: number) => ({ score, max: 25, feedback: 'f', fixes: ['x'] });
const scores = (t: number) => ({
  total_score: t, grade: 'B',
  section_scores: { hero: section(t / 4), social_proof: section(10), clarity: section(10), conversion: section(10) },
  roast: 'r', top_fixes: ['a', 'b', 'c'], competitor_edge: 'e',
});

const geminiFetch = vi.fn();
function geminiReply(obj: unknown) {
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  vi.mocked(fetchPageBounded).mockReset();
  geminiFetch.mockReset();
  vi.stubGlobal('fetch', geminiFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('roastPage', () => {
  it('rejects a private URL with code SSRF before any Gemini call', async () => {
    await expect(roastPage({ url: 'http://127.0.0.1/', apiKey: 'k' })).rejects.toMatchObject({ code: 'SSRF' });
    expect(fetchPageBounded).not.toHaveBeenCalled();
    expect(geminiFetch).not.toHaveBeenCalled();
  });

  it('rejects without calling Gemini when the page fetch fails', async () => {
    vi.mocked(fetchPageBounded).mockRejectedValue(new Error('HTTP 500'));
    await expect(roastPage({ url: 'https://example.com', apiKey: 'k' })).rejects.toThrow('HTTP 500');
    expect(geminiFetch).not.toHaveBeenCalled();
  });

  it('score mode returns total_score and grade', async () => {
    vi.mocked(fetchPageBounded).mockResolvedValue('page text');
    geminiFetch.mockResolvedValue(geminiReply(scores(72)));
    const r = await roastPage({ url: 'https://example.com', apiKey: 'k', mode: 'score' });
    expect(r.scores?.total_score).toBe(72);
    expect(r.scores?.grade).toBe('B');
    expect(r.roastLines[0]).toBe('r');
  });

  it('compare mode returns comparison.winner', async () => {
    vi.mocked(fetchPageBounded).mockResolvedValue('page text');
    geminiFetch
      .mockResolvedValueOnce(geminiReply(scores(80)))
      .mockResolvedValueOnce(geminiReply(scores(60)))
      .mockResolvedValueOnce(geminiReply({ verdict: 'A wins', analysis: 'because' }));
    const r = await roastPage({ url: 'https://a.example', compareWith: 'https://b.example', apiKey: 'k', mode: 'compare' });
    expect(r.comparison?.winner).toBe('A');
    expect(r.comparison?.margin).toBe(20);
    expect(r.comparison?.verdict).toBe('A wins');
  });
});
