import { Telegram, TelegramError, unchanged } from './telegram';
import type { Application, Env } from './types';
import { applicationView, reviewButtons } from './views';

interface Job {
  id: number;
  kind: 'application' | 'sync' | 'result' | 'broadcast';
  application_id: number | null;
  target: string;
  body: string | null;
  attempts: number;
}

export async function expandBroadcasts(env: Env) {
  const job = await env.DB.prepare(
    'SELECT id, cursor, max_user_id, created_at FROM broadcasts WHERE expanded = 0 ORDER BY id LIMIT 1',
  ).first<{ id: number; cursor: number; max_user_id: number; created_at: number }>();
  if (!job) return;
  const { results } = await env.DB.prepare(`
    SELECT id FROM users WHERE started = 1 AND blocked = 0 AND id > ? AND id <= ? AND created_at <= ?
    ORDER BY id LIMIT 100`).bind(job.cursor, job.max_user_id, job.created_at).all<{ id: number }>();
  const last = results.at(-1)?.id ?? job.cursor;
  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO outbox (kind, broadcast_id, target, body)
      SELECT 'broadcast', b.id, CAST(u.id AS TEXT), b.body FROM users u JOIN broadcasts b ON b.id = ?
      WHERE b.expanded = 0 AND b.cursor = ? AND u.id > ? AND u.id <= ?
        AND u.created_at <= b.created_at AND u.started = 1 AND u.blocked = 0
    `).bind(job.id, job.cursor, job.cursor, last),
    env.DB.prepare('UPDATE broadcasts SET cursor = ?, expanded = ? WHERE id = ? AND cursor = ?')
      .bind(last, Number(results.length < 100), job.id, job.cursor),
  ]);
}

export async function deliver(env: Env, limit = 12) {
  const token = crypto.randomUUID();
  const db = env.DB;
  const telegram = new Telegram(env.BOT_TOKEN);
  const { results } = await db.prepare(`
    UPDATE outbox SET lease = ?, ready_at = unixepoch() + 120
    WHERE id IN (
      SELECT o.id FROM outbox o WHERE o.state = 'pending' AND o.ready_at <= unixepoch() AND (
        o.kind NOT IN ('result', 'sync') OR NOT EXISTS (
          SELECT 1 FROM outbox prev WHERE prev.application_id = o.application_id AND prev.kind = o.kind
            AND prev.state = 'pending' AND prev.id < o.id
        )
      )
      ORDER BY CASE o.kind WHEN 'broadcast' THEN 1 ELSE 0 END, o.id LIMIT ?
    )
    RETURNING id, kind, application_id, target, body, attempts
  `).bind(token, limit).all<Job>();

  for (const job of results.sort((a, b) => a.id - b.id)) {
    try {
      const state = await deliverOne(db, telegram, job);
      await db.prepare('UPDATE outbox SET state = ?, lease = NULL, last_error = NULL WHERE id = ? AND lease = ?')
        .bind(state, job.id, token).run();
    } catch (error) {
      const code = error instanceof TelegramError ? error.code : 503;
      const attempts = job.attempts + 1;
      const delay = Math.max(Math.min(60 * 2 ** (attempts - 1), 3600),
        error instanceof TelegramError ? error.retryAfter : 0);
      const permanent = [400, 403, 404].includes(code) && job.kind !== 'application';
      await db.prepare(`
        UPDATE outbox SET attempts = ?, ready_at = unixepoch() + ?, lease = NULL, state = ?, last_error = ?
        WHERE id = ? AND lease = ?`)
        .bind(attempts, delay, permanent || attempts >= 12 ? 'failed' : 'pending', String(code), job.id, token).run();
      if (code === 429) {
        await db.prepare('UPDATE outbox SET ready_at = unixepoch() + ?, lease = NULL WHERE lease = ?')
          .bind(delay, token).run();
        break;
      }
    }
  }
}

async function deliverOne(db: D1Database, telegram: Telegram, job: Job): Promise<'sent' | 'skipped'> {
  if (job.kind === 'broadcast') {
    const blocked = await db.prepare('SELECT blocked FROM users WHERE id = ?').bind(job.target).first<number>('blocked');
    if (blocked !== 0) return 'skipped';
  }
  if (job.kind === 'broadcast' || job.kind === 'result') {
    if (!job.body) return 'skipped';
    await telegram.send(job.target, job.body);
    return 'sent';
  }
  const app = await db.prepare('SELECT * FROM applications WHERE id = ?').bind(job.application_id).first<Application>();
  if (!app) return 'skipped';
  const message = applicationView(app, true);
  const keyboard = reviewButtons(app);
  if (job.kind === 'application') {
    if (app.admin_message_id) return 'sent';
    const sent = await telegram.send(job.target, message, keyboard);
    await db.prepare('UPDATE applications SET admin_message_id = ? WHERE id = ? AND admin_message_id IS NULL')
      .bind(sent.message_id, app.id).run();
  } else if (app.admin_message_id) {
    try {
      await telegram.edit(job.target, app.admin_message_id, message, keyboard);
    } catch (error) {
      if (!unchanged(error)) throw error;
    }
  }
  return 'sent';
}
