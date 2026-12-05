import { runRubric, type Rubric } from '../ai-tool-kit.js';
import { validatePublicUrl, fetchPageBounded, SsrfError } from './page-fetch.js';

const SCORE_SYSTEM_PROMPT = `You are a brutally honest landing page conversion expert. You audit pages using four proven CRO frameworks.

SCORING SYSTEM (total 100 points):

**Section 1: Hero Section (25 points)**
- Headline clarity — does it communicate the value prop in under 8 words? (0–8)
- Subheadline — does it expand on the promise with specifics? (0–7)
- CTA visibility — is there a clear, contrasting call-to-action above the fold? (0–5)
- Visual hierarchy — does the eye flow naturally headline → subhead → CTA? (0–5)

**Section 2: Social Proof (25 points)**
- Testimonials present with names/photos/companies? (0–8)
- Trust logos — recognizable brands, press mentions, certifications? (0–7)
- Quantified proof — user counts, revenue numbers, success metrics? (0–5)
- Risk reversal — guarantees, free trials, money-back signals? (0–5)

**Section 3: Clarity & Persuasion (25 points)**
- 5-second test — can a visitor understand what this is and who it's for in 5 seconds? (0–8)
- Benefits over features — does it lead with outcomes, not capabilities? (0–7)
- Readability — short sentences, simple words, scannable formatting? (0–5)
- Objection handling — are common doubts addressed before the CTA? (0–5)

**Section 4: Conversion Architecture (25 points)**
- CTA frequency — multiple CTAs without being pushy? (0–7)
- Friction reduction — minimal form fields, clear next step? (0–7)
- Urgency/scarcity — legitimate time or supply constraints? (0–5)
- Page speed/load signals — bloated content, excessive scripts mentioned? (0–6)

GRADING SCALE:
90–100: A+ | 85–89: A | 80–84: A- | 75–79: B+ | 70–74: B | 65–69: B- | 60–64: C+ | 55–59: C | 50–54: C- | 40–49: D | 0–39: F

Respond ONLY with valid JSON matching this exact schema — no markdown, no extra text.`;

const COMPARE_SYSTEM_PROMPT = `You are a world-class landing page conversion expert. You will be given two scored landing pages with their section breakdowns. Your job is to determine which page converts better and why.

Respond ONLY with valid JSON — no markdown, no extra text.`;

const SECTION_SCHEMA = {
  type: 'object',
  properties: {
    score: { type: 'number' },
    max: { type: 'number' },
    feedback: { type: 'string' },
    fixes: { type: 'array', items: { type: 'string' } },
  },
  required: ['score', 'max', 'feedback', 'fixes'],
};

const PAGE_ROAST_SCHEMA = {
  type: 'object',
  properties: {
    total_score: { type: 'number' },
    grade: { type: 'string' },
    section_scores: {
      type: 'object',
      properties: {
        hero: SECTION_SCHEMA,
        social_proof: SECTION_SCHEMA,
        clarity: SECTION_SCHEMA,
        conversion: SECTION_SCHEMA,
      },
      required: ['hero', 'social_proof', 'clarity', 'conversion'],
    },
    roast: { type: 'string' },
    top_fixes: { type: 'array', items: { type: 'string' } },
    competitor_edge: { type: 'string' },
  },
  required: ['total_score', 'grade', 'section_scores', 'roast', 'top_fixes', 'competitor_edge'],
};

const COMPARE_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string' },
    analysis: { type: 'string' },
  },
  required: ['verdict', 'analysis'],
};

function buildScorePrompt(url: string, html: string): string {
  return `Audit this landing page (URL: ${url}).\n\nPage content:\n${html}`;
}

interface ComparePromptInput {
  urlA: string;
  scoreA: {
    total_score: number;
    section_scores: {
      hero: { score: number };
      social_proof: { score: number };
      clarity: { score: number };
      conversion: { score: number };
    };
  };
  urlB: string;
  scoreB: {
    total_score: number;
    section_scores: {
      hero: { score: number };
      social_proof: { score: number };
      clarity: { score: number };
      conversion: { score: number };
    };
  };
  winner: 'A' | 'B' | 'tie';
  margin: number;
  sectionWinners: {
    hero: 'A' | 'B' | 'tie';
    social_proof: 'A' | 'B' | 'tie';
    clarity: 'A' | 'B' | 'tie';
    conversion: 'A' | 'B' | 'tie';
  };
}

function buildComparisonPrompt(input: ComparePromptInput): string {
  const { urlA, scoreA, urlB, scoreB, winner, margin, sectionWinners } = input;
  const sA = scoreA.section_scores;
  const sB = scoreB.section_scores;
  return `Page A: ${urlA}
Total: ${scoreA.total_score}/100 | Hero: ${sA.hero.score}/25 | Social Proof: ${sA.social_proof.score}/25 | Clarity: ${sA.clarity.score}/25 | Conversion: ${sA.conversion.score}/25

Page B: ${urlB}
Total: ${scoreB.total_score}/100 | Hero: ${sB.hero.score}/25 | Social Proof: ${sB.social_proof.score}/25 | Clarity: ${sB.clarity.score}/25 | Conversion: ${sB.conversion.score}/25

Overall winner: Page ${winner}${winner !== 'tie' ? ` by ${margin} points` : ' (tied)'}
Section winners: Hero → ${sectionWinners.hero} | Social Proof → ${sectionWinners.social_proof} | Clarity → ${sectionWinners.clarity} | Conversion → ${sectionWinners.conversion}

Write the verdict and analysis.`;
}

export interface SectionScore {
  score: number;
  max: number;
  feedback: string;
  fixes: string[];
}

export interface PageRoastScores {
  total_score: number;
  grade: string;
  section_scores: {
    hero: SectionScore;
    social_proof: SectionScore;
    clarity: SectionScore;
    conversion: SectionScore;
  };
  roast: string;
  top_fixes: string[];
  competitor_edge: string;
}

interface ComparisonVerdict {
  verdict: string;
  analysis: string;
}

export interface ComparisonResult {
  winner: 'A' | 'B' | 'tie';
  margin: number;
  section_winners: {
    hero: 'A' | 'B' | 'tie';
    social_proof: 'A' | 'B' | 'tie';
    clarity: 'A' | 'B' | 'tie';
    conversion: 'A' | 'B' | 'tie';
  };
  verdict: string;
  analysis: string;
}

type ScoreInput = { url: string; html: string };

const PAGE_ROAST_RUBRIC: Rubric<PageRoastScores> = {
  system: SCORE_SYSTEM_PROMPT,
  schema: PAGE_ROAST_SCHEMA,
  prompt: (input) => {
    const { url, html } = input as ScoreInput;
    return buildScorePrompt(url, html);
  },
  map: (raw) => raw as PageRoastScores,
};

const COMPARE_ANALYSIS_RUBRIC: Rubric<ComparisonVerdict> = {
  system: COMPARE_SYSTEM_PROMPT,
  schema: COMPARE_SCHEMA,
  prompt: (input) => buildComparisonPrompt(input as ComparePromptInput),
  map: (raw) => raw as ComparisonVerdict,
};

const DEFAULT_MODEL = 'gemini-flash-latest';

/** Validates and fetches a public page. Any URL rejection surfaces with code 'SSRF'. */
async function fetchPublicPage(raw: string): Promise<string> {
  let url: URL;
  try {
    url = validatePublicUrl(raw);
  } catch (e) {
    if (e instanceof SsrfError || (e as { code?: string })?.code === 'SSRF') throw e;
    throw new SsrfError((e as Error)?.message || 'Invalid URL.');
  }
  return fetchPageBounded(url);
}

export interface RoastOptions {
  url: string;
  apiKey: string;
  mode?: 'score' | 'compare' | 'roast';
  compareWith?: string;
  model?: string;
}

export interface RoastResult {
  url: string;
  mode: 'score' | 'compare' | 'roast';
  /** Populated for score/roast modes; null for compare. */
  scores: PageRoastScores | null;
  scoreA?: PageRoastScores;
  scoreB?: PageRoastScores;
  compareWith?: string;
  comparison?: ComparisonResult;
  /** [roast, fix1, fix2, fix3, competitor_edge] for score/roast; [verdict] for compare. */
  roastLines: string[];
  raw: unknown;
  durationMs: number;
}

export async function roastPage(opts: RoastOptions): Promise<RoastResult> {
  if ((opts.mode ?? 'score') === 'compare') {
    return roastCompare(opts);
  }
  const start = Date.now();
  const html = await fetchPublicPage(opts.url);
  const result = await runRubric({
    apiKey: opts.apiKey,
    rubric: PAGE_ROAST_RUBRIC,
    input: { url: opts.url, html },
    model: opts.model ?? DEFAULT_MODEL,
  });
  const scores = result.scores;
  return {
    url: opts.url,
    mode: opts.mode ?? 'score',
    scores,
    roastLines: [scores.roast, ...scores.top_fixes, scores.competitor_edge],
    raw: result.raw,
    durationMs: Date.now() - start,
  };
}

async function roastCompare(opts: RoastOptions): Promise<RoastResult> {
  if (!opts.compareWith) throw new Error('compareWith is required for compare mode');
  const start = Date.now();

  const [html, html2] = await Promise.all([
    fetchPublicPage(opts.url),
    fetchPublicPage(opts.compareWith),
  ]);

  const [resultA, resultB] = await Promise.all([
    runRubric({
      apiKey: opts.apiKey,
      rubric: PAGE_ROAST_RUBRIC,
      input: { url: opts.url, html },
      model: opts.model ?? DEFAULT_MODEL,
    }),
    runRubric({
      apiKey: opts.apiKey,
      rubric: PAGE_ROAST_RUBRIC,
      input: { url: opts.compareWith, html: html2 },
      model: opts.model ?? DEFAULT_MODEL,
    }),
  ]);

  const scoreA = resultA.scores;
  const scoreB = resultB.scores;

  const sWin = (a: number, b: number): 'A' | 'B' | 'tie' =>
    a > b ? 'A' : b > a ? 'B' : 'tie';

  const winner: 'A' | 'B' | 'tie' = sWin(scoreA.total_score, scoreB.total_score);
  const margin = Math.abs(scoreA.total_score - scoreB.total_score);
  const sectionWinners = {
    hero: sWin(scoreA.section_scores.hero.score, scoreB.section_scores.hero.score),
    social_proof: sWin(
      scoreA.section_scores.social_proof.score,
      scoreB.section_scores.social_proof.score,
    ),
    clarity: sWin(scoreA.section_scores.clarity.score, scoreB.section_scores.clarity.score),
    conversion: sWin(
      scoreA.section_scores.conversion.score,
      scoreB.section_scores.conversion.score,
    ),
  };

  const compResult = await runRubric({
    apiKey: opts.apiKey,
    rubric: COMPARE_ANALYSIS_RUBRIC,
    input: { urlA: opts.url, scoreA, urlB: opts.compareWith, scoreB, winner, margin, sectionWinners },
    model: opts.model ?? DEFAULT_MODEL,
  });

  const comparison: ComparisonResult = {
    winner,
    margin,
    section_winners: sectionWinners,
    verdict: compResult.scores.verdict,
    analysis: compResult.scores.analysis,
  };

  return {
    url: opts.url,
    mode: 'compare',
    scores: null,
    scoreA,
    scoreB,
    compareWith: opts.compareWith,
    comparison,
    roastLines: [scoreA.roast, scoreB.roast, comparison.verdict],
    raw: { a: resultA.raw, b: resultB.raw, comparison: compResult.raw },
    durationMs: Date.now() - start,
  };
}
