import type { FastifyInstance } from 'fastify';
import { dbGet, dbAll, dbRun } from '../../db.js';
import { getTokenBalance, deductToken, refundTokens } from '../../services/tokens.js';
import { requireAuth } from '../../clerk.js';
import { creditGate, toolErrorReply, enforceCallLimits, isAdminEmail } from './_shared.js';
import { getActiveSubscriptionLive } from '../../services/stripe.js';
import { grantFreeTokens, hasTokenAccount } from '../../services/tokens.js';
import { roastPage } from '../../services/page-roast-engine.js';
import { AI_UNAVAILABLE_MESSAGE, isAiOutage, reportAiFailure, reportAiSuccess } from '../../services/ai-health.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { offerById } from '../../../shared/agent-offers.js';
import { formatCents, WALLET_TOPUP_CENTS } from '../../../shared/bilko-menu.js';

const BUY_URL = 'https://bilko.run/buy/pageroast-credits-7';

const SINGLE_CREDIT_OFFER = offerById('pageroast-credit-1');
if (!SINGLE_CREDIT_OFFER) throw new Error('pageroast-credit-1 offer missing from shared/agent-offers.ts');
const WALLET_OFFER = offerById(`credits-${WALLET_TOPUP_CENTS[0] / 100}`);
if (!WALLET_OFFER) throw new Error('wallet top-up offer missing from shared/agent-offers.ts');

/** Price-bearing roast_page description, built from the shared offer catalog so it cannot drift from checkout. */
export const ROAST_PAGE_DESCRIPTION =
  `Brutally honest conversion audit of a public landing page URL (scores, grade, roast). ` +
  `Price: ${formatCents(SINGLE_CREDIT_OFFER.amountCents)} per audit, paid as 1 PageRoast credit, or ${formatCents(SINGLE_CREDIT_OFFER.amountCents)} from the Bilko Credits wallet when no PageRoast credit is left. ` +
  `Needs "Authorization: Bearer bkk_..." (the key owner pays). ` +
  `No key: the tool returns an error naming the checkout link ${BUY_URL} (7 credits); give your person ${SINGLE_CREDIT_OFFER.buyUrl} (${formatCents(SINGLE_CREDIT_OFFER.amountCents)}) or ${WALLET_OFFER.buyUrl} (${formatCents(WALLET_OFFER.amountCents)} wallet top-up); the checkout success page shows the bkk_ key.`;

function mcpError(text: string) {
  return { isError: true, content: [{ type: 'text' as const, text }] };
}

/** Registers the paid `roast_page` tool on the catalog MCP server. Mirrors POST /api/demos/page-roast. */
export function registerPageRoastMcpTool(
  server: McpServer,
  auth: { email: string | null; ipHash: string; invalidKey?: boolean },
): void {
  server.registerTool(
    'roast_page',
    {
      title: 'Roast a landing page',
      description: ROAST_PAGE_DESCRIPTION,
      inputSchema: { url: z.string().min(1).max(2000) },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ url }) => {
      const email = auth.email;
      if (!email) {
        return mcpError(
          `${auth.invalidKey ? 'Invalid API key. ' : 'API key required. '}roast_page costs 1 credit. Buy credits and get a key at ${BUY_URL}, then send "Authorization: Bearer bkk_...".`,
        );
      }
      const rawUrl = url.trim();
      if (!rawUrl) return mcpError('URL is required.');

      const limit = await enforceCallLimits(
        { userEmail: email, ipHash: auth.ipHash, isAdmin: isAdminEmail(email), appSlug: 'page-roast' },
        1,
      );
      if (!limit.ok) return mcpError(limit.reason);

      if (!(await hasTokenAccount(email))) await grantFreeTokens(email);
      const sub = await getActiveSubscriptionLive(email);
      const isPro = sub.isPro;

      let balance: number;
      if (isPro) { balance = await getTokenBalance(email); } else {
        const deducted = await deductToken(email, 1, 'page_roast_mcp');
        if (!deducted.success) return mcpError(`No credits remaining. Buy credits at ${BUY_URL}.`);
        balance = deducted.balance;
      }

      try {
        const result = await roastPage({ url: rawUrl, apiKey: process.env.GEMINI_API_KEY!, mode: 'score' });
        await reportAiSuccess();
        const parsed = result.scores!;
        try {
          const parsedUrl = new URL(rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`);
          const domain = parsedUrl.hostname.replace(/^www\./, '');
          await dbRun('INSERT INTO roast_history (url, score, grade, roast) VALUES (?, ?, ?, ?)', domain, parsed.total_score, parsed.grade, parsed.roast);
          await dbRun('INSERT INTO user_roasts (email, url, score, grade, roast, result_json) VALUES (?, ?, ?, ?, ?, ?)',
            email, rawUrl, parsed.total_score, parsed.grade, parsed.roast, JSON.stringify(parsed),
          );
        } catch { /* best effort */ }
        return { content: [{ type: 'text' as const, text: JSON.stringify({ ...parsed, usage: { balance, gated: false } }, null, 2) }] };
      } catch (err: any) {
        if (!isPro) await refundTokens(email, 1, 'page_roast_mcp_refund').catch((e) => console.error('refund_failed', e));
        if (err?.code === 'SSRF') return mcpError('Invalid URL.');
        console.error('page_roast_mcp', err);
        await reportAiFailure(err, 'page_roast_mcp');
        if (isAiOutage(err)) return mcpError(AI_UNAVAILABLE_MESSAGE);
        return mcpError('page_roast failed. Please try again.');
      }
    },
  );
}

const STATS_TTL_MS = 60_000;

export function registerPageRoastRoutes(app: FastifyInstance): void {
  // ── Public stats (for social proof) ─────────────────────────────
  let statsMemo: { value: { totalRoasts: number; totalUsers: number }; expires: number } | null = null;
  app.get('/api/roasts/stats', async () => {
    if (statsMemo && statsMemo.expires > Date.now()) return statsMemo.value;
    const total = await dbGet<{ n: number }>('SELECT COUNT(*) as n FROM roast_history');
    const users = await dbGet<{ n: number }>('SELECT COUNT(*) as n FROM token_balances');
    const value = { totalRoasts: total?.n ?? 0, totalUsers: users?.n ?? 0 };
    statsMemo = { value, expires: Date.now() + STATS_TTL_MS };
    return value;
  });

  // ── Recent roasts feed (public) ─────────────────────────────────
  app.get('/api/roasts/recent', async () => {
    return dbAll('SELECT url, score, grade, roast, created_at FROM roast_history ORDER BY created_at DESC LIMIT 20');
  });

  // ── User's past roasts (Clerk auth required) ──
  app.get('/api/roasts/mine', async (req, reply) => {
    const email = await requireAuth(req, reply);
    if (!email) return;
    return dbAll('SELECT id, url, score, grade, roast, created_at FROM user_roasts WHERE email = ? ORDER BY created_at DESC LIMIT 50', email);
  });

  app.get('/api/roasts/mine/:id', async (req, reply) => {
    const email = await requireAuth(req, reply);
    if (!email) return;
    const { id } = req.params as { id: string };
    const row = await dbGet<any>('SELECT * FROM user_roasts WHERE id = ? AND email = ?', parseInt(id, 10), email);
    if (!row) {
      reply.status(404);
      return { error: 'Roast not found.' };
    }
    return { ...row, result: JSON.parse(row.result_json) };
  });

  app.post('/api/demos/page-roast', async (req, reply) => {
    const body = req.body as { url?: string; email?: string } | null;
    const rawUrl = (body?.url ?? '').trim();
    if (!rawUrl) {
      reply.status(400);
      return { error: 'URL is required.' };
    }

    const gate = await creditGate(req, reply, { endpoint: 'page-roast', cost: 1 });
    if (!gate) return;
    const { email, isPro } = gate;

    let balance: number;
    if (isPro) { balance = await getTokenBalance(email); } else {
      const deducted = await deductToken(email, 1, 'page_roast');
      if (!deducted.success) { reply.status(402); return { error: 'No credits remaining.', requiresTokens: true, balance: deducted.balance }; }
      balance = deducted.balance;
    }

    try {
      const result = await roastPage({
        url: rawUrl,
        apiKey: process.env.GEMINI_API_KEY!,
        mode: 'score',
      });

      await reportAiSuccess();
      const parsed = result.scores!;

      try {
        const parsedUrl = new URL(rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`);
        const domain = parsedUrl.hostname.replace(/^www\./, '');
        await dbRun('INSERT INTO roast_history (url, score, grade, roast) VALUES (?, ?, ?, ?)', domain, parsed.total_score, parsed.grade, parsed.roast);
        await dbRun('INSERT INTO user_roasts (email, url, score, grade, roast, result_json) VALUES (?, ?, ?, ?, ?, ?)',
          email, rawUrl, parsed.total_score, parsed.grade, parsed.roast, JSON.stringify(parsed),
        );
      } catch { /* best effort */ }

      return { ...parsed, usage: { balance, gated: false } };
    } catch (err: any) {
      if (!isPro) await refundTokens(email, 1, 'page_roast_refund').catch((e) => console.error('refund_failed', e));
      if (err?.code === 'SSRF') { reply.status(400); return { error: 'Invalid URL.' }; }
      return toolErrorReply(reply, err, 'page_roast');
    }
  });

  app.post('/api/demos/page-roast/compare', async (req, reply) => {
    const body = req.body as { url_a?: string; url_b?: string; email?: string } | null;
    const rawUrlA = (body?.url_a ?? '').trim();
    const rawUrlB = (body?.url_b ?? '').trim();
    if (!rawUrlA || !rawUrlB) {
      reply.status(400);
      return { error: 'Both URLs are required.' };
    }

    const gate = await creditGate(req, reply, { endpoint: 'page-roast', cost: 2 });
    if (!gate) return;
    const { email, isPro } = gate;

    let balance: number;
    if (isPro) { balance = await getTokenBalance(email); } else {
      const deducted = await deductToken(email, 2, 'page_roast_compare');
      if (!deducted.success) { reply.status(402); return { error: 'A/B Compare costs 2 credits. Buy credits to unlock.', requiresTokens: true, balance: deducted.balance }; }
      balance = deducted.balance;
    }

    try {
      const result = await roastPage({
        url: rawUrlA,
        apiKey: process.env.GEMINI_API_KEY!,
        mode: 'compare',
        compareWith: rawUrlB,
      });

      await reportAiSuccess();
      return { score_a: result.scoreA, score_b: result.scoreB, comparison: result.comparison, usage: { balance, gated: false } };
    } catch (err: any) {
      if (!isPro) await refundTokens(email, 2, 'page_roast_compare_refund').catch((e) => console.error('refund_failed', e));
      if (err?.code === 'SSRF') { reply.status(400); return { error: 'Invalid URL.' }; }
      return toolErrorReply(reply, err, 'page_roast_compare');
    }
  });
}
