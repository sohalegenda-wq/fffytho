import type { BotContext } from './context';
import { logError } from './telegram';
import type { Application, Draft } from './types';
import {
  applicationView, button, careerLink, draftView, labels, mainMenu, menuButton,
  nameKey, number, playerName, subscription, welcome,
} from './views';

export const PAGE_SIZE = 6;

export async function playerCallback(ctx: BotContext, data: string) {
  if (!data.startsWith('d:') && ctx.admin) await ctx.clearAdminFlow();
  if (data === 'home') return ctx.screen(welcome, mainMenu);
  if (data === 'rules') {
    return ctx.screen(
      'ПРАВИЛА\n\nПодавайте заявки на футболистов виртуальных лиг. Укажите имя и фамилию игрока и ссылку на Telegram-канал его карьеры.\n\nДля подачи нужна подписка на @TimohaIntex. Один пользователь может подать до трёх заявок за час. Повторная заявка с тем же именем и ссылкой не принимается.\n\nРейтинг от 1 до 99 выставляет администратор. Результат появится в разделе «Мои заявки». При подаче администратор получает ваш Telegram ID и имя пользователя, если оно указано.',
      [menuButton],
    );
  }
  if (data === 'about') {
    return ctx.screen('О ПРОЕКТЕ\n\nRatePlayer (RP) — сервис оценки футболистов виртуальных футбольных лиг. Администратор рассматривает карьеру игрока, выставляет рейтинг и оставляет комментарий.', [menuButton]);
  }
  if (data === 'submit') return openDraft(ctx);

  const mine = /^mine:(\d{1,8})$/.exec(data);
  if (mine) return history(ctx, Number(mine[1]));
  const detail = /^p:(\d+):(\d{1,8})$/.exec(data);
  if (detail) {
    const app = await ctx.db.prepare('SELECT * FROM applications WHERE id = ? AND user_id = ?')
      .bind(Number(detail[1]), ctx.id).first<Application>();
    return ctx.screen(app ? applicationView(app, false) : 'Заявка недоступна.',
      [[button('К списку заявок', `mine:${detail[2]}`)], menuButton]);
  }

  const action = /^d:(cancel|edit|confirm):([a-f0-9-]{36})$/.exec(data);
  if (!action) return ctx.screen('Кнопка устарела. Откройте главное меню.', [menuButton]);
  const draft = await getDraft(ctx);
  if (!draft || draft.nonce !== action[2]) {
    return ctx.screen('Черновик изменился или уже отправлен.', [[button('Отправить игрока', 'submit')], menuButton]);
  }
  if (action[1] === 'cancel') {
    await ctx.db.prepare('DELETE FROM drafts WHERE user_id = ? AND nonce = ?').bind(ctx.id, draft.nonce).run();
    return ctx.screen('Заявка отменена.', mainMenu);
  }
  if (draft.step !== 'preview') return ctx.screen(...draftView(draft));
  if (action[1] === 'edit') {
    const nonce = crypto.randomUUID();
    await ctx.db.prepare("UPDATE drafts SET step = 'name', nonce = ? WHERE user_id = ?")
      .bind(nonce, ctx.id).run();
    return ctx.screen(...draftView({ ...draft, step: 'name', nonce }));
  }
  return confirmDraft(ctx, draft);
}

export async function playerText(ctx: BotContext, text: string) {
  const draft = await getDraft(ctx);
  if (!draft) return ctx.screen('Выберите действие в главном меню.', mainMenu);
  const [prompt, keyboard] = draftView(draft);
  if (draft.step === 'preview') return ctx.screen(prompt, keyboard);
  const value = draft.step === 'name' ? playerName(text) : careerLink(text);
  if (!value) {
    const instruction = draft.step === 'name'
      ? 'Укажите имя и фамилию буквами, например Ким Санчес.'
      : 'Нужна прямая ссылка на канал или ссылка-приглашение Telegram, например https://t.me/playercareer.';
    return ctx.screen(instruction, keyboard);
  }
  const nonce = crypto.randomUUID();
  const next: Draft = draft.step === 'name'
    ? { ...draft, step: 'link', name: value, nonce }
    : { ...draft, step: 'preview', career_url: value, nonce };
  await ctx.db.prepare('UPDATE drafts SET step = ?, name = ?, career_url = ?, nonce = ? WHERE user_id = ?')
    .bind(next.step, next.name, next.career_url, nonce, ctx.id).run();
  return ctx.screen(...draftView(next));
}

function getDraft(ctx: BotContext) {
  return ctx.db.prepare('SELECT * FROM drafts WHERE user_id = ?').bind(ctx.id).first<Draft>();
}

async function verifySubscription(ctx: BotContext, draft: Draft | null) {
  let member: { status: string; is_member?: boolean };
  try {
    member = await ctx.telegram.call('getChatMember', { chat_id: ctx.env.REQUIRED_CHANNEL, user_id: ctx.id });
  } catch (error) {
    logError(error);
    await ctx.screen('Сейчас не удалось проверить подписку. Попробуйте ещё раз чуть позже.', subscription(ctx.env.REQUIRED_CHANNEL, draft));
    return false;
  }
  if (['member', 'administrator', 'creator'].includes(member.status) ||
      (member.status === 'restricted' && member.is_member === true)) return true;
  await ctx.screen('Для подачи заявки подпишитесь на канал @TimohaIntex.', subscription(ctx.env.REQUIRED_CHANNEL, draft));
  return false;
}

async function openDraft(ctx: BotContext) {
  const existing = await getDraft(ctx);
  if (!(await verifySubscription(ctx, existing))) return;
  if (existing) return ctx.screen(...draftView(existing));
  const draft: Draft = { step: 'name', name: null, career_url: null, nonce: crypto.randomUUID() };
  await ctx.db.prepare('INSERT INTO drafts (user_id, step, nonce) VALUES (?, ?, ?)')
    .bind(ctx.id, draft.step, draft.nonce).run();
  return ctx.screen(...draftView(draft));
}

async function confirmDraft(ctx: BotContext, draft: Draft) {
  if (!draft.name || !draft.career_url) return openDraft(ctx);
  if (!(await verifySubscription(ctx, draft))) return;
  const chat = await ctx.applicationChat();
  const [, keyboard] = draftView(draft);
  if (!/^-[1-9]\d{0,15}$/.test(chat)) {
    return ctx.screen('Приём заявок ещё не настроен. Черновик сохранён, попробуйте позже.', keyboard);
  }

  const key = nameKey(draft.name);
  const app = await ctx.db.prepare(`
    INSERT INTO applications (user_id, username, player_name, name_key, career_url, career_key, chat_id)
    SELECT id, username, ?, ?, ?, ?, ? FROM users
    WHERE id = ? AND blocked = 0 AND (
      SELECT count(*) FROM applications WHERE user_id = ? AND created_at > unixepoch() - 3600
    ) < 3 AND NOT EXISTS (
      SELECT 1 FROM applications WHERE user_id = users.id AND name_key = ? AND career_key = ?
    )
    ON CONFLICT (user_id, name_key, career_key) DO NOTHING RETURNING id
  `).bind(draft.name, key, draft.career_url, draft.career_url, chat, ctx.id, ctx.id, key, draft.career_url).first<{ id: number }>();
  if (!app) {
    const duplicate = await ctx.db.prepare(`
      SELECT id FROM applications WHERE user_id = ? AND name_key = ? AND career_key = ?
    `).bind(ctx.id, key, draft.career_url).first<number>('id');
    if (duplicate) {
      return ctx.screen(`Такая заявка уже есть (${number(duplicate)}).`, [
        [button('Открыть заявку', `p:${duplicate}:0`)], ...keyboard,
      ]);
    }
    const blocked = await ctx.db.prepare('SELECT blocked FROM users WHERE id = ?').bind(ctx.id).first<number>('blocked');
    return ctx.screen(blocked ? 'Доступ к боту ограничен.' : 'Достигнут лимит: три заявки в час. Черновик сохранён.', keyboard);
  }
  ctx.queued = true;
  await ctx.db.prepare('DELETE FROM drafts WHERE user_id = ? AND nonce = ?').bind(ctx.id, draft.nonce).run();
  return ctx.screen(`Заявка ${number(app.id)} принята. Статус: ожидает оценки.`, [
    [button('Открыть заявку', `p:${app.id}:0`)], menuButton,
  ]);
}

async function history(ctx: BotContext, page: number) {
  const { results } = await ctx.db.prepare('SELECT id, player_name, status FROM applications WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?')
    .bind(ctx.id, PAGE_SIZE + 1, page * PAGE_SIZE).all<Application>();
  const keys = results.slice(0, PAGE_SIZE).map(app =>
    [button(`${number(app.id)} · ${app.player_name}`.slice(0, 64), `p:${app.id}:${page}`)]);
  const nav = pagination(page, results.length, 'mine');
  const body = results.slice(0, PAGE_SIZE).map(a => `${number(a.id)} · ${a.player_name} · ${labels[a.status]}`).join('\n');
  return ctx.screen('МОИ ЗАЯВКИ\n\n' + (body || 'На этой странице нет заявок.'), [...keys, ...nav, menuButton]);
}

export function pagination(page: number, count: number, prefix: string) {
  const nav = [];
  if (page > 0) nav.push(button('Назад', `${prefix}:${page - 1}`));
  if (count > PAGE_SIZE) nav.push(button('Далее', `${prefix}:${page + 1}`));
  return nav.length ? [nav] : [];
}
