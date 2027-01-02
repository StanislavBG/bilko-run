/**
 * Makes an AI outage visible: every failed Gemini call becomes an app_errors row (admin error
 * report), and a failure only the owner can fix (no credit, key refused) opens one cost_alerts
 * row that stays open until a call succeeds again. Reporting never throws into a tool request.
 */
import { dbRun } from '../db.js';
import { GeminiError } from '../ai-tool-kit.js';
import { AI_DOWN_ALERT_KIND } from '../../shared/ai-alert.js';

export const AI_ERRORS_APP = 'ai-tools';
export const AI_UNAVAILABLE_MESSAGE =
  'This tool is temporarily unavailable. You were not charged and no free use was counted. Please try again later.';

const ACTIONS = {
  no_credit: 'The Google AI account is out of credit. Add credit in Google AI Studio.',
  refused: 'Google refuses the AI key or model. Check GEMINI_API_KEY on Render.',
} as const;

/** True when retrying cannot help: the owner has to add credit or repair the key. */
export function isAiOutage(err: unknown): err is GeminiError & { reason: keyof typeof ACTIONS } {
  return err instanceof GeminiError && err.reason !== undefined;
}

/** Records a failed tool call. Errors that did not come from Gemini are ignored. */
export async function reportAiFailure(err: unknown, tool: string, url = ''): Promise<void> {
  if (!(err instanceof GeminiError)) return;
  const now = Math.floor(Date.now() / 1000);
  try {
    await dbRun(
      `INSERT INTO app_errors (app, name, msg, url, context_json, created_at, env) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      AI_ERRORS_APP,
      `gemini.${err.reason ?? err.status ?? 'no_response'}`,
      isAiOutage(err) ? ACTIONS[err.reason] : err.message,
      url.split('?')[0].slice(0, 500),
      JSON.stringify({ tool, status: err.status ?? null }),
      now,
      process.env.NODE_ENV === 'production' ? 'prod' : 'dev',
    );
    if (!isAiOutage(err)) return;
    // One statement, so simultaneous failures still open a single alert.
    await dbRun(
      `INSERT INTO cost_alerts (alert_kind, details_json, created_at)
       SELECT ?, ?, ? WHERE NOT EXISTS
         (SELECT 1 FROM cost_alerts WHERE alert_kind = ? AND resolved_at IS NULL)`,
      AI_DOWN_ALERT_KIND,
      JSON.stringify({ reason: err.reason, status: err.status ?? null, tool, action: ACTIONS[err.reason] }),
      now,
      AI_DOWN_ALERT_KIND,
    );
  } catch (e) {
    console.error('[ai-health] could not record the failure', e);
  }
}

/** Closes the open outage alert once Gemini answers again. */
export async function reportAiSuccess(): Promise<void> {
  try {
    await dbRun(
      `UPDATE cost_alerts SET resolved_at = ? WHERE alert_kind = ? AND resolved_at IS NULL`,
      Math.floor(Date.now() / 1000), AI_DOWN_ALERT_KIND,
    );
  } catch (e) {
    console.error('[ai-health] could not close the alert', e);
  }
}
