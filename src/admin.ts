import type { BotContext } from './context';
import { PAGE_SIZE, pagination } from './player';
import type { AdminFlow, Application, Chat, Keyboard, Status } from './types';
import { adminButton, adminMenu, applicationView, button, labels, menuButton, nameKey, number, reviewButtons } from './views';

const listTitles: Record<Status | 'all' | 'edit' | 'search', string> = {
  all: 'ВСЕ ЗАЯВКИ',
  pending: 'НЕОБРАБОТАННЫЕ ЗАЯВКИ',
  rated: 'ОЦЕНЁННЫЕ ИГРОКИ',
  rejected: 'ОТКЛОНЁННЫЕ ЗАЯВКИ',
  edit: 'ИЗМЕНЕНИЕ ОЦЕНКИ',
  search: 'ПОИСК ИГРОКА',
};

export async function openAdmin(ctx: BotContext) {
  if (!ctx.admin) return;
  await ctx.clearAdminFlow();
  return ctx.screen('RATEPLAYER | АДМИН-ПАНЕЛЬ', adminMenu);
}

export async function setChat(ctx: BotContext, chat: Chat) {
  if (!ctx.admin) return;
  if (chat.type === 'private') return chatHelp(ctx);
  if (!['group', 'supergroup'].includes(chat.type) || chat.username) {
    await ctx.telegram.send(chat.id, 'Для заявок требуется закрытая группа.');
    return;
  }
  await ctx.db.prepare(`
    INSERT INTO settings (key, value) VALUES ('application_chat', ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value
  `).bind(String(chat.id)).run();
  await ctx.telegram.send(chat.id, 'Чат привязан к RatePlayer. Новые заявки будут поступать сюда.');
}

export async function adminCallback(ctx: BotContext, data: string, chat: Chat) {
  if (!ctx.admin) return ctx.answer('Только администратор RatePlayer.', true);

  const review = /^a:(rate|reject|edit):(\d+)$/.exec(data);
  if (review) {
    const app = await getApplication(ctx, Number(review[2]));
    if (chat.type !== 'private' && (!app || String(chat.id) !== app.chat_id ||
        (app.admin_message_id && ctx.callback?.message?.message_id !== app.admin_message_id))) {
      return ctx.answer('Заявка недоступна в этом чате.', true);
    }
    if (chat.type !== 'private' && !ctx.user) {
      return ctx.answer('Сначала откройте бота в личных сообщениях и отправьте /start.', true);
    }
    if (chat.type !== 'private') await ctx.answer('Продолжите в личных сообщениях с RatePlayer.');
    else await ctx.answer();
    return beginReview(ctx, app, review[1] as NonNullable<AdminFlow['mode']>, chat.type !== 'private');
  }
  if (chat.type !== 'private') return ctx.answer('Откройте /admin в личных сообщениях.', true);
  await ctx.answer();
  if (data === 'admin') return openAdmin(ctx);
  if (data === 'a:chat') return chatHelp(ctx);
  if (data === 'a:stats') return statistics(ctx);
  const start = /^a:(search|broadcast|block|unblock)$/.exec(data);
  if (start) {
    const prompts: Record<string, string> = {
      search: 'Введите имя, фамилию или часть имени игрока.',
      broadcast: 'Введите текст рассылки (до 3500 символов). Бот покажет его перед отправкой.',
      block: 'Введите Telegram ID пользователя, которого нужно заблокировать.',
      unblock: 'Введите Telegram ID пользователя, которого нужно разблокировать.',
    };
    const flow = await saveFlow(ctx, start[1]);
    return ctx.screen(prompts[start[1]], flowButtons(flow));
  }

  const list = /^a:list:(all|pending|rated|rejected):(\d{1,8})$/.exec(data);
  if (list) return adminList(ctx, list[1] as Status | 'all', Number(list[2]));
  const editList = /^a:editlist:(\d{1,8})$/.exec(data);
  if (editList) return adminList(ctx, 'edit', Number(editList[1]));
  const searchPage = /^a:find:(\d{1,8})$/.exec(data);
  if (searchPage) {
    const flow = await getAdminFlow(ctx);
    if (flow?.step !== 'search_results' || !flow.body) return ctx.screen('Введите запрос через «Поиск игрока».', [adminButton]);
    return adminList(ctx, 'search', Number(searchPage[1]), flow.body);
  }
  const view = /^a:view:(\d+):(all|pending|rated|rejected|edit|search):(\d{1,8})$/.exec(data);
  if (view) {
    const app = await getApplication(ctx, Number(view[1]));
    return detail(ctx, app, [[button('К списку', `${listPrefix(view[2])}:${view[3]}`)], adminButton]);
  }
  const retry = /^a:retry:(\d+)$/.exec(data);
  if (retry) return retryApplication(ctx, Number(retry[1]));

  const action = /^a:(cancel|commit):([a-f0-9-]{36})$/.exec(data);
  if (!action) return ctx.screen('Кнопка устарела. Откройте админ-панель.', [adminButton]);
  const flow = await getAdminFlow(ctx);
  if (!flow || flow.nonce !== action[2]) {
    return ctx.screen('Действие уже завершено или изменилось.', [adminButton]);
  }
  if (action[1] === 'cancel') return openAdmin(ctx);
  if (flow.step === 'review_confirm') return finishReview(ctx, flow);
  if (flow.step === 'broadcast_confirm') return sendBroadcast(ctx, flow);
  return ctx.screen('Заполните данные перед подтверждением.', flowButtons(flow));
}

export async function adminText(ctx: BotContext, input: string): Promise<boolean> {
  if (!ctx.admin) return false;
  const flow = await getAdminFlow(ctx);
  if (!flow) return false;
  const text = input.trim();
  if (flow.step === 'search' || flow.step === 'search_results') {
    if (!text || text.length > 90) {
      await ctx.screen('Введите поисковый запрос до 90 символов.', flowButtons(flow));
    } else {
      await saveFlow(ctx, 'search_results', { body: text });
      await adminList(ctx, 'search', 0, text);
    }
    return true;
  }
  if (flow.step === 'block' || flow.step === 'unblock') {
    await changeBlock(ctx, flow, text);
    return true;
  }
  if (flow.step === 'broadcast') {
    if (!text || text.length > 3500) {
      await ctx.screen('Введите текст от 1 до 3500 символов.', flowButtons(flow));
    } else {
      const next = await saveFlow(ctx, 'broadcast_confirm', { body: text });
      const count = await ctx.db.prepare('SELECT count(*) AS n FROM users WHERE blocked = 0 AND started = 1').first<number>('n');
      await ctx.screen(`ПРЕДПРОСМОТР РАССЫЛКИ\n\nПолучателей: ${count}\n\n${text}`, confirmButtons(next));
    }
    return true;
  }
  if (flow.step === 'review_rating') {
    if (!/^(?:[1-9]|[1-9][0-9])$/.test(text)) {
      await ctx.screen('Введите целое число от 1 до 99.', flowButtons(flow));
    } else {
      const next = await saveFlow(ctx, 'review_note', { ...flow, rating: Number(text) });
      await ctx.screen('Введите комментарий к оценке (до 1500 символов).', flowButtons(next));
    }
    return true;
  }
  if (flow.step === 'review_note') {
    if (!text || text.length > 1500) {
      await ctx.screen('Введите текст от 1 до 1500 символов.', flowButtons(flow));
    } else {
      const app = await getApplication(ctx, flow.application_id);
      if (!app || app.version !== flow.version) {
        await ctx.clearAdminFlow();
        await ctx.screen('Заявка уже изменилась. Откройте её заново.', [adminButton]);
      } else {
        const next = await saveFlow(ctx, 'review_confirm', { ...flow, body: text });
        const verdict = flow.mode === 'reject' ? `Причина: ${text}` : `Рейтинг: ${flow.rating}\nКомментарий: ${text}`;
        await ctx.screen(`ПОДТВЕРЖДЕНИЕ\n\nЗаявка ${number(app.id)}\nИгрок: ${app.player_name}\n${verdict}`, confirmButtons(next));
      }
    }
    return true;
  }
  if (flow.step.endsWith('_confirm')) {
    await ctx.telegram.send(ctx.id, 'Подтвердите или отмените действие кнопкой под предпросмотром.');
    return true;
  }
  return false;
}

function getApplication(ctx: BotContext, id: number | null) {
  return ctx.db.prepare('SELECT * FROM applications WHERE id = ?').bind(id).first<Application>();
}

function getAdminFlow(ctx: BotContext) {
  return ctx.db.prepare('SELECT * FROM admin_flow WHERE user_id = ?').bind(ctx.id).first<AdminFlow>();
}

async function saveFlow(ctx: BotContext, step: string, values: Partial<AdminFlow> = {}) {
  const flow: AdminFlow = {
    application_id: null, version: null, mode: null, rating: null, body: null,
    ...values, step, nonce: crypto.randomUUID(),
  };
  await ctx.db.prepare(`
    INSERT INTO admin_flow (user_id, step, application_id, version, mode, rating, body, nonce)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET
      step = excluded.step, application_id = excluded.application_id, version = excluded.version,
      mode = excluded.mode, rating = excluded.rating, body = excluded.body, nonce = excluded.nonce
  `).bind(ctx.id, step, flow.application_id, flow.version, flow.mode, flow.rating, flow.body, flow.nonce).run();
  return flow;
}

function flowButtons(flow: AdminFlow): Keyboard {
  return [[button('Отменить', `a:cancel:${flow.nonce}`)], adminButton];
}

function confirmButtons(flow: AdminFlow): Keyboard {
  return [[button('Подтвердить', `a:commit:${flow.nonce}`), button('Отменить', `a:cancel:${flow.nonce}`)], adminButton];
}

async function beginReview(ctx: BotContext, app: Application | null, mode: NonNullable<AdminFlow['mode']>, fromGroup: boolean) {
  const allowed = mode === 'edit' ? 'rated' : 'pending';
  if (!app || app.status !== allowed) {
    return ctx.screen('Заявка недоступна для этого действия.', [adminButton], fromGroup);
  }
  const step = mode === 'reject' ? 'review_note' : 'review_rating';
  const flow = await saveFlow(ctx, step, { application_id: app.id, version: app.version, mode });
  const prompt = mode === 'reject' ? 'Введите причину отклонения (до 1500 символов).' : 'Введите рейтинг от 1 до 99.';
  return ctx.screen(`Заявка ${number(app.id)} · ${app.player_name}\n\n${prompt}`, flowButtons(flow), fromGroup);
}

async function finishReview(ctx: BotContext, flow: AdminFlow) {
  if (!flow.body || !flow.mode || (flow.mode !== 'reject' && flow.rating === null)) return openAdmin(ctx);
  const status = flow.mode === 'reject' ? 'rejected' : 'rated';
  const previous = flow.mode === 'edit' ? 'rated' : 'pending';
  const result = await ctx.db.prepare(`
    UPDATE applications SET status = ?, rating = ?, note = ?, version = version + 1
    WHERE id = ? AND version = ? AND status = ? RETURNING *
  `).bind(status, flow.rating, flow.body, flow.application_id, flow.version, previous).first<Application>();
  if (result) ctx.queued = true;
  await ctx.clearAdminFlow();
  if (!result) return ctx.screen('Заявка уже обработана или изменилась.', [adminButton]);
  return detail(ctx, result, [adminButton]);
}

function listPrefix(mode: string) {
  if (mode === 'edit') return 'a:editlist';
  if (mode === 'search') return 'a:find';
  return `a:list:${mode}`;
}

async function adminList(ctx: BotContext, mode: keyof typeof listTitles, page: number, query?: string) {
  if (mode !== 'search') await ctx.clearAdminFlow();
  const status = mode === 'edit' ? 'rated' : mode;
  const where = mode === 'search' ? 'WHERE instr(name_key, ?) > 0' : mode === 'all' ? '' : 'WHERE status = ?';
  const args = mode === 'search' ? [nameKey(query ?? '')] : mode === 'all' ? [] : [status];
  const { results } = await ctx.db.prepare(`SELECT id, player_name, status FROM applications ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .bind(...args, PAGE_SIZE + 1, page * PAGE_SIZE).all<Application>();
  const shown = results.slice(0, PAGE_SIZE);
  const keys = shown.map(app => [
    button(`${number(app.id)} · ${app.player_name} · ${labels[app.status]}`.slice(0, 64), `a:view:${app.id}:${mode}:${page}`),
  ]);
  return ctx.screen(`${listTitles[mode]}${query ? `\nЗапрос: ${query}` : ''}\n\n${shown.length ? 'Выберите заявку.' : 'На этой странице нет заявок.'}`, [
    ...keys, ...pagination(page, results.length, listPrefix(mode)), ...(mode === 'search' ? [[button('Новый поиск', 'a:search')]] : []), adminButton,
  ]);
}

async function detail(ctx: BotContext, app: Application | null, back: Keyboard) {
  if (!app) return ctx.screen('Заявка не найдена.', back);
  const failed = await ctx.db.prepare("SELECT id FROM outbox WHERE application_id = ? AND kind = 'application' AND state = 'failed'")
    .bind(app.id).first<number>('id');
  const retry = failed ? [[button('Повторить отправку в чат', `a:retry:${app.id}`)]] : [];
  const notice = failed ? '\n\nКарточка не доставлена в закрытый чат.' : '';
  return ctx.screen(applicationView(app, true) + notice, [...reviewButtons(app), ...retry, ...back]);
}

async function retryApplication(ctx: BotContext, id: number) {
  const chat = await ctx.applicationChat();
  if (!/^-[1-9]\d{0,15}$/.test(chat)) return chatHelp(ctx);
  const changes = await ctx.db.batch([
    ctx.db.prepare(`
      UPDATE applications SET chat_id = ? WHERE id = ? AND admin_message_id IS NULL
        AND EXISTS (SELECT 1 FROM outbox WHERE application_id = ? AND kind = 'application' AND state = 'failed')
    `).bind(chat, id, id),
    ctx.db.prepare(`
      UPDATE outbox SET target = ?, attempts = 0, state = 'pending', ready_at = unixepoch(), last_error = NULL
      WHERE application_id = ? AND kind = 'application' AND state = 'failed'
    `).bind(chat, id),
  ]);
  ctx.queued = changes[1].meta.changes > 0;
  return detail(ctx, await getApplication(ctx, id), [adminButton]);
}

async function chatHelp(ctx: BotContext) {
  await ctx.clearAdminFlow();
  const chat = await ctx.applicationChat();
  return ctx.screen(
    `ЗАКРЫТЫЙ ЧАТ ЗАЯВОК\n\n${chat ? `Привязан чат ${chat}.` : 'Чат ещё не привязан.'}\n\nДобавьте бота в закрытую группу и отправьте /setchat прямо в этой группе. Новые заявки будут поступать туда.`,
    [adminButton],
  );
}

async function changeBlock(ctx: BotContext, flow: AdminFlow, input: string) {
  const id = Number(input);
  if (!/^[1-9]\d{0,15}$/.test(input) || !Number.isSafeInteger(id) || id === ctx.id) {
    return ctx.screen('Укажите числовой Telegram ID пользователя. Учётная запись администратора защищена.', flowButtons(flow));
  }
  const blocked = flow.step === 'block';
  const target = await ctx.db.prepare(`
    INSERT INTO users (id, blocked) VALUES (?, ?)
    ON CONFLICT (id) DO UPDATE SET blocked = excluded.blocked RETURNING id
  `).bind(id, Number(blocked)).first<number>('id');
  await ctx.clearAdminFlow();
  return ctx.screen(`Пользователь ${target} ${blocked ? 'заблокирован' : 'разблокирован'}.`, [adminButton]);
}

async function sendBroadcast(ctx: BotContext, flow: AdminFlow) {
  if (!flow.body) return openAdmin(ctx);
  const result = await ctx.db.batch([
    ctx.db.prepare(`
      INSERT INTO broadcasts (body, max_user_id)
      SELECT body, (SELECT coalesce(max(id), 0) FROM users WHERE started = 1) FROM admin_flow
      WHERE user_id = ? AND nonce = ? AND step = 'broadcast_confirm' RETURNING id
    `).bind(ctx.id, flow.nonce),
    ctx.db.prepare('DELETE FROM admin_flow WHERE user_id = ? AND nonce = ?').bind(ctx.id, flow.nonce),
  ]);
  const id = (result[0].results[0] as { id: number } | undefined)?.id;
  if (!id) return ctx.screen('Рассылка уже подтверждена или отменена.', [adminButton]);
  ctx.queued = true;
  return ctx.screen(`Рассылка ${number(id)} поставлена в очередь. Прогресс доступен в «Статистике пользователей».`, [
    [button('Статистика пользователей', 'a:stats')], adminButton,
  ]);
}

async function statistics(ctx: BotContext) {
  await ctx.clearAdminFlow();
  const [counts, apps, delivery, broadcasts] = await Promise.all([
    ctx.db.prepare('SELECT count(*) AS total, coalesce(sum(blocked), 0) AS blocked FROM users WHERE started = 1')
      .first<{ total: number; blocked: number }>(),
    ctx.db.prepare('SELECT status, count(*) AS n FROM applications GROUP BY status').all<{ status: Status; n: number }>(),
    ctx.db.prepare("SELECT count(*) AS n FROM outbox WHERE state = 'failed' AND kind = 'application'").first<number>('n'),
    ctx.db.prepare(`
      SELECT b.id, b.expanded,
        count(CASE o.state WHEN 'sent' THEN 1 END) AS sent,
        count(CASE o.state WHEN 'failed' THEN 1 END) AS failed,
        count(CASE o.state WHEN 'pending' THEN 1 END) AS pending,
        count(CASE o.state WHEN 'skipped' THEN 1 END) AS skipped
      FROM (SELECT id, expanded FROM broadcasts ORDER BY id DESC LIMIT 5) b
      LEFT JOIN outbox o ON o.broadcast_id = b.id GROUP BY b.id ORDER BY b.id DESC
    `).all<{ id: number; expanded: number; sent: number; failed: number; pending: number; skipped: number }>(),
  ]);
  const statuses = Object.fromEntries(apps.results.map(row => [row.status, row.n]));
  const recent = broadcasts.results.map(row => `${number(Number(row.id))} · доставлено ${row.sent} · в очереди ${row.pending} · ошибок ${row.failed} · пропущено ${row.skipped}${row.expanded ? '' : ' · добавляются получатели'}`);
  const lines = [
    'СТАТИСТИКА ПОЛЬЗОВАТЕЛЕЙ', '', `Открыли бота: ${counts?.total ?? 0}`, `Заблокировано: ${counts?.blocked ?? 0}`, '',
    ...Object.entries(labels).map(([id, label]) => `${label}: ${statuses[id] ?? 0}`),
    `Карточек с ошибкой доставки: ${delivery ?? 0}`,
    ...(recent.length ? ['', 'Последние рассылки', ...recent] : []),
  ];
  return ctx.screen(lines.join('\n'), [[button('Обновить', 'a:stats')], adminButton, menuButton]);
}
