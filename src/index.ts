import { adminCallback, adminText, openAdmin, setChat } from './admin';
import { ADMIN_ID, BotContext } from './context';
import { deliver, expandBroadcasts } from './outbox';
import { playerCallback, playerText } from './player';
import { logError, Telegram, TelegramError } from './telegram';
import type { Env, Update, User } from './types';
import { mainMenu, welcome } from './views';

const secretHeader = 'X-Telegram-Bot-Api-Secret-Token';
const response = (body = 'OK', status = 200) => new Response(body, { status });

export default {
  async fetch(request: Request, env: Env, execution: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/' && request.method === 'GET') return response('RatePlayer');
    if (!['/webhook', '/setup-webhook'].includes(url.pathname)) return response('Not found', 404);
    if (request.method !== 'POST') return response('Method not allowed', 405);
    if (!validSecret(env.WEBHOOK_SECRET, request.headers.get(secretHeader))) return response('Forbidden', 403);
    if (!env.BOT_TOKEN || env.ADMIN_ID !== String(ADMIN_ID) || env.REQUIRED_CHANNEL !== '@TimohaIntex') {
      return response('Worker configuration error', 503);
    }

    if (url.pathname === '/setup-webhook') {
      try {
        const telegram = new Telegram(env.BOT_TOKEN);
        await telegram.call('setMyName', { name: 'RatePlayer' });
        await telegram.call('setMyCommands', {
          commands: [{ command: 'start', description: 'Открыть главное меню' }],
          scope: { type: 'all_private_chats' },
        });
        await telegram.call('setWebhook', {
          url: new URL('/webhook', url).href,
          secret_token: env.WEBHOOK_SECRET,
          allowed_updates: ['message', 'callback_query'],
          max_connections: 8,
        });
        return response('Webhook configured');
      } catch (error) {
        logError(error);
        return response('Telegram setup failed', 502);
      }
    }

    const text = await request.text();
    if (text.length > 131_072) return response('Request too large', 413);
    let update: Update;
    try {
      update = JSON.parse(text);
    } catch {
      return response('Invalid JSON', 400);
    }
    if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) return response('Invalid update', 400);

    try {
      return await processUpdate(env, update, execution);
    } catch (error) {
      logError(error);
      return response('Try again', 503);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env) {
    await expandBroadcasts(env);
    await deliver(env);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM processed_updates WHERE created_at < unixepoch() - 172800'),
      env.DB.prepare('DELETE FROM user_leases WHERE expires_at < unixepoch()'),
    ]);
  },
} satisfies ExportedHandler<Env>;

function validSecret(expected: string, received: string | null) {
  if (!received || !/^[A-Za-z0-9_-]{24,256}$/.test(expected ?? '') || expected.length !== received.length) return false;
  const encoder = new TextEncoder();
  const supplied = encoder.encode(received);
  const trusted = encoder.encode(expected);
  return supplied.byteLength === trusted.byteLength && crypto.subtle.timingSafeEqual(trusted, supplied);
}

async function processUpdate(env: Env, update: Update, execution: ExecutionContext) {
  const callback = update.callback_query;
  const message = callback ? callback.message : update.message;
  const actor = callback ? callback.from : message?.from;
  if (!message?.chat || !actor || !Number.isSafeInteger(actor.id) || actor.id <= 0 || actor.is_bot || message.sender_chat) {
    return response();
  }
  const chat = message.chat;
  const privateChat = chat.type === 'private' && chat.id === actor.id;
  const group = chat.type === 'group' || chat.type === 'supergroup';
  const input = typeof message.text === 'string' ? message.text : '';
  const command = /^\/(start|admin|setchat)(?:@[a-z0-9_]+)?(?:\s|$)/i.exec(input)?.[1]?.toLowerCase();
  if (!privateChat && !(group && (callback || command === 'setchat'))) return response();

  const db = env.DB;
  const lease = crypto.randomUUID();
  const acquired = await db.prepare(`
    INSERT INTO user_leases (user_id, token, expires_at)
      SELECT ?, ?, unixepoch() + 90 WHERE NOT EXISTS (SELECT 1 FROM processed_updates WHERE id = ?)
    ON CONFLICT (user_id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
      WHERE user_leases.expires_at < unixepoch()
    RETURNING token
  `).bind(actor.id, lease, update.update_id).first<string>('token');
  if (!acquired) {
    const done = await db.prepare('SELECT 1 AS done FROM processed_updates WHERE id = ?')
      .bind(update.update_id).first<number>('done');
    return done ? response() : response('Try again', 503);
  }

  const admin = actor.id === ADMIN_ID;
  let ctx: BotContext | undefined;
  try {
    const user = privateChat ? await db.prepare(`
      INSERT INTO users (id, username, started, window_count)
      VALUES (?, ?, 1, 1)
      ON CONFLICT (id) DO UPDATE SET username = excluded.username, started = 1, last_seen = unixepoch(),
        window_count = CASE WHEN users.window_start <= unixepoch() - 10 THEN 1 ELSE min(users.window_count + 1, 30) END,
        window_start = CASE WHEN users.window_start <= unixepoch() - 10 THEN unixepoch() ELSE users.window_start END
      RETURNING id, blocked, menu_id, window_count
    `).bind(actor.id, actor.username ?? null).first<User>() :
      admin ? await db.prepare('SELECT id, blocked, menu_id, window_count FROM users WHERE id = ? AND started = 1')
        .bind(actor.id).first<User>() : null;
    ctx = new BotContext(env, actor, user, callback);
    await route(ctx, chat, privateChat, input, command);
    await db.prepare('INSERT INTO processed_updates (id) VALUES (?) ON CONFLICT DO NOTHING')
      .bind(update.update_id).run();
    return response();
  } finally {
    if (ctx?.queued) execution.waitUntil(deliver(env, 4).catch(logError));
    await db.prepare('DELETE FROM user_leases WHERE user_id = ? AND token = ?').bind(actor.id, lease).run();
  }
}

async function route(ctx: BotContext, chat: NonNullable<Update['message']>['chat'], privateChat: boolean, input: string, command?: string) {
  const callback = ctx.callback;
  if (callback) {
    const data = typeof callback.data === 'string' ? callback.data : '';
    if (data === 'admin' || data.startsWith('a:')) return adminCallback(ctx, data, chat);
    if (!privateChat) return ctx.answer();
    if (ctx.user?.blocked && !ctx.admin) return ctx.answer('Доступ к боту ограничен.', true);
    if (!ctx.admin && ctx.user && ctx.user.window_count > 18) return ctx.answer('Слишком часто. Попробуйте через несколько секунд.');
    await ctx.answer();
    return playerCallback(ctx, data);
  }
  if (command === 'setchat' && ctx.admin) return setChat(ctx, chat);
  if (!privateChat) return;
  if (ctx.user?.blocked && !ctx.admin) {
    if (ctx.user.window_count === 1) return ctx.screen('Доступ к боту ограничен.', [], true);
    return;
  }
  if (!ctx.admin && ctx.user && ctx.user.window_count > 18) {
    if (ctx.user.window_count === 19) return ctx.screen('Слишком много действий. Попробуйте через несколько секунд.', mainMenu);
    return;
  }
  if (command === 'start') {
    if (ctx.admin) await ctx.clearAdminFlow();
    return ctx.screen(welcome, mainMenu, true);
  }
  if (command === 'admin' || command === 'setchat') {
    if (ctx.admin) return openAdmin(ctx);
    return ctx.screen('Команда доступна только администратору.', mainMenu);
  }
  if (!input) return ctx.telegram.send(ctx.id, 'Пожалуйста, отправьте текстовое сообщение.');
  if (input.startsWith('/')) return ctx.screen('Используйте /start, чтобы открыть главное меню.', mainMenu);
  try {
    if (ctx.admin && await adminText(ctx, input)) return;
    return await playerText(ctx, input);
  } catch (error) {
    if (error instanceof TelegramError && error.code === 403) return;
    throw error;
  }
}
