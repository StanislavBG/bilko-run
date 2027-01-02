#!/usr/bin/env node
/**
 * Shows the owner a desktop notification when bilko.run opens an "AI tools are down" alert, once
 * per alert. Runs from a local systemd timer (docs/observability.md, "When the AI tools stop
 * working"): production sends no mail, so this is the channel that reaches a person.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AI_DOWN_ALERT_KIND } from '../shared/ai-alert.js';

const BASE = process.env.BILKO_BASE ?? 'https://bilko.run';
const KEY_FILE = join(homedir(), '.config/bilko-host/admin-key');
const STATE_FILE = join(homedir(), '.local/state/bilko-ai-alert/last-id');

export interface OpenAlert { id: number; alert_kind: string; details_json: string }

/** The newest AI outage alert the owner has not been told about, or null. */
export function unseenAlert(alerts: OpenAlert[], lastId: number): OpenAlert | null {
  return alerts
    .filter((a) => a.alert_kind === AI_DOWN_ALERT_KIND && a.id > lastId)
    .sort((a, b) => b.id - a.id)[0] ?? null;
}

function readLastId(): number {
  try {
    return Number(readFileSync(STATE_FILE, 'utf8')) || 0;
  } catch {
    return 0;
  }
}

async function main(): Promise<void> {
  const key = readFileSync(KEY_FILE, 'utf8').trim();
  const res = await fetch(`${BASE}/api/admin/cost`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) throw new Error(`GET /api/admin/cost answered ${res.status}`);
  const { openAlerts } = (await res.json()) as { openAlerts: OpenAlert[] };
  const alert = unseenAlert(openAlerts, readLastId());
  if (!alert) {
    console.log('ai-alert-notify: nothing new');
    return;
  }
  const { action } = JSON.parse(alert.details_json) as { action?: string };
  execFileSync('notify-send', [
    '--urgency=critical', 'bilko.run AI tools are down', `${action ?? 'See the alert.'} Details: ${BASE}/admin/cost`,
  ]);
  // Saved only after the notification worked, so a failed one is tried again next run.
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, String(alert.id));
  console.log(`ai-alert-notify: notified about alert ${alert.id}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => { console.error(e); process.exit(1); });
}
