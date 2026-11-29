// RatePlayer (RP) · Cloudflare Workers + D1
// D1 binding: DB. Cloudflare secrets: BOT_TOKEN, WEBHOOK_SECRET.

// Telegram Bot API
class TelegramError extends Error {
    method;
    code;
    retryAfter;
    constructor(method, code, description, retryAfter = 0) {
        super(description);
        this.method = method;
        this.code = code;
        this.retryAfter = retryAfter;
    }
}
class Telegram {
    token;
    constructor(token) {
        this.token = token;
    }
    async call(method, payload = {}) {
        try {
            const response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(5_000),
                redirect: 'manual',
            });
            const result = await response.json();
            if (!response.ok || !result.ok) {
                throw new TelegramError(method, result.error_code ?? response.status, result.description ?? 'Telegram API error', result.parameters?.retry_after);
            }
            return result.result;
        }
        catch (error) {
            if (error instanceof TelegramError)
                throw error;
            throw new TelegramError(method, 503, 'Telegram API unavailable');
        }
    }
    send(chat, text, keyboard = []) {
        return this.call('sendMessage', {
            chat_id: chat,
            text,
            reply_markup: { inline_keyboard: keyboard },
            link_preview_options: { is_disabled: true },
        });
    }
    edit(chat, message, text, keyboard = []) {
        return this.call('editMessageText', {
            chat_id: chat,
            message_id: message,
            text,
            reply_markup: { inline_keyboard: keyboard },
            link_preview_options: { is_disabled: true },
        });
    }
    async answer(id, text, alert = false) {
        try {
            await this.call('answerCallbackQuery', { callback_query_id: id, text, show_alert: alert });
        }
        catch (error) {
            logError(error);
        }
    }
}
function unchanged(error) {
    return error instanceof TelegramError && /message is not modified/i.test(error.message);
}
function logError(error) {
    if (error instanceof TelegramError) {
        console.warn('Telegram API', error.method, error.code);
    }
    else {
        console.error('RatePlayer operation failed', error instanceof Error ? error.name : 'UnknownError');
    }
}

// Интерфейс бота и проверка ввода
const labels = {
    pending: 'Ожидает оценки',
    rated: 'Оценено',
    rejected: 'Отклонено',
};
const button = (text, callback_data) => ({ text, callback_data });
const menuButton = [button('Главное меню', 'home')];
const adminButton = [button('Админ-панель', 'admin')];
const welcome = 'Добро пожаловать в RatePlayer!\n\nЗдесь вы можете отправить своего футболиста на профессиональную оценку.';
const mainMenu = [
    [button('Отправить игрока', 'submit')],
    [button('Мои заявки', 'mine:0')],
    [button('Правила', 'rules'), button('О проекте', 'about')],
];
const adminMenu = [
    [button('Все заявки', 'a:list:all:0'), button('Необработанные заявки', 'a:list:pending:0')],
    [button('Оценённые игроки', 'a:list:rated:0'), button('Отклонённые заявки', 'a:list:rejected:0')],
    [button('Поиск игрока', 'a:search'), button('Изменение оценки', 'a:editlist:0')],
    [button('Статистика пользователей', 'a:stats'), button('Рассылка сообщений', 'a:broadcast')],
    [button('Блокировка', 'a:block'), button('Разблокировка', 'a:unblock')],
    [button('Закрытый чат заявок', 'a:chat')],
    menuButton,
];
const subscription = (channel, draft) => [
    [{ text: 'Подписаться на канал', url: `https://t.me/${channel.slice(1)}` }],
    [button('Проверить подписку', 'submit')],
    ...(draft ? [[button('Отменить', `d:cancel:${draft.nonce}`)]] : []),
    menuButton,
];
function draftView(draft) {
    const cancel = [button('Отменить', `d:cancel:${draft.nonce}`)];
    if (draft.step === 'preview') {
        return [`RATEPLAYER | ПРОВЕРКА ЗАЯВКИ\n\nИгрок: ${draft.name}\nКанал карьеры: ${draft.career_url}`, [
                [button('Подтвердить', `d:confirm:${draft.nonce}`), button('Изменить', `d:edit:${draft.nonce}`)],
                cancel, menuButton,
            ]];
    }
    return [
        draft.step === 'name' ? 'Введите имя и фамилию футболиста.' : 'Отправьте ссылку на Telegram-канал карьеры футболиста.',
        [cancel, menuButton],
    ];
}
function resultLines(application) {
    if (application.status === 'rated') {
        return [`Рейтинг: ${application.rating}`, `Комментарий: ${application.note}`];
    }
    if (application.status === 'rejected')
        return [`Причина: ${application.note}`];
    return [];
}
const dateFormat = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Asia/Almaty',
    dateStyle: 'short',
    timeStyle: 'short',
});
const number = (id) => '#' + String(id).padStart(4, '0');
function applicationView(application, admin) {
    const title = admin && application.status === 'pending' ? 'НОВАЯ ЗАЯВКА' : 'ЗАЯВКА';
    const sender = application.username ? `@${application.username}` : 'без username';
    return [
        `RATEPLAYER | ${title}`, '', `Номер заявки: ${number(application.id)}`, '',
        `Игрок: ${application.player_name}`,
        `Канал карьеры: ${application.career_url}`,
        ...(admin ? [`Отправитель: ${sender}`, `Telegram ID: ${application.user_id}`] : []),
        `Дата подачи: ${dateFormat.format(application.created_at * 1000)} (Алматы)`, '',
        `Статус: ${labels[application.status]}`,
        ...resultLines(application),
    ].join('\n');
}
function reviewButtons(application) {
    if (application.status === 'pending') {
        return [[button('Оценить игрока', `a:rate:${application.id}`), button('Отклонить заявку', `a:reject:${application.id}`)]];
    }
    if (application.status === 'rated')
        return [[button('Изменить оценку', `a:edit:${application.id}`)]];
    return [];
}
function playerName(input) {
    const value = input.normalize('NFKC').trim().replace(/[^\S\r\n]+/gu, ' ');
    if (value.length > 90 || !/^[\p{L}\p{M}][\p{L}\p{M}.'’\-]*(?: [\p{L}\p{M}][\p{L}\p{M}.'’\-]*)+$/u.test(value)) {
        return null;
    }
    return value;
}
function nameKey(name) {
    return name.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}
function careerLink(input) {
    const match = /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([a-z][a-z0-9_]{3,31}|\+[a-z0-9_-]{8,128}|joinchat\/[a-z0-9_-]{8,128})\/?$/i.exec(input.trim());
    if (!match)
        return null;
    const path = match[1];
    if (/^joinchat\//i.test(path))
        return 'https://t.me/+' + path.split('/')[1];
    if (path.startsWith('+'))
        return 'https://t.me/' + path;
    if (/^(share|proxy|socks|iv|addstickers|addemoji|setlanguage|login|confirmphone|invoice|boost|giftcode|addlist|contact|m|nft|bg)$/i.test(path))
        return null;
    return 'https://t.me/' + path.toLowerCase();
}

// Обработка диалогов
const ADMIN_ID = 8481252448;
const REQUIRED_CHANNEL = '@TimohaIntex';
class BotContext {
    env;
    actor;
    user;
    callback;
    telegram;
    queued = false;
    constructor(env, actor, user, callback) {
        this.env = env;
        this.actor = actor;
        this.user = user;
        this.callback = callback;
        this.telegram = new Telegram(env.BOT_TOKEN);
    }
    get db() {
        return this.env.DB;
    }
    get admin() {
        return this.actor.id === ADMIN_ID;
    }
    get id() {
        return this.actor.id;
    }
    async screen(text, keyboard, fresh = false, privateOnly = false) {
        const source = this.callback?.message;
        const messageId = source?.chat.type === 'private' ? source.message_id : this.user?.menu_id;
        if (!fresh && !privateOnly && messageId) {
            try {
                await this.telegram.edit(this.id, messageId, text, keyboard);
            }
            catch (error) {
                if (!unchanged(error)) {
                    if (!(error instanceof TelegramError) || error.code !== 400 ||
                        !/message to edit not found|message can't be edited|there is no text in the message/i.test(error.message)) {
                        throw error;
                    }
                    await this.sendScreen(text, keyboard);
                    return;
                }
            }
            if (this.user?.menu_id !== messageId)
                await this.saveMenu(messageId);
        }
        else {
            await this.sendScreen(text, keyboard);
        }
    }
    async answer(text, alert = false) {
        if (this.callback)
            await this.telegram.answer(this.callback.id, text, alert);
    }
    async applicationChat() {
        const saved = await this.db.prepare("SELECT value FROM settings WHERE key = 'application_chat'")
            .first('value');
        return saved || this.env.APPLICATION_CHAT_ID || '';
    }
    clearAdminFlow() {
        return this.db.prepare('DELETE FROM admin_flow WHERE user_id = ?').bind(this.id).run();
    }
    async sendScreen(text, keyboard) {
        const message = await this.telegram.send(this.id, text, keyboard);
        await this.saveMenu(message.message_id);
    }
    async saveMenu(id) {
        await this.db.prepare('UPDATE users SET menu_id = ? WHERE id = ?').bind(id, this.id).run();
    }
}

// Подача и история заявок
const PAGE_SIZE = 6;
async function playerCallback(ctx, data) {
    if (!data.startsWith('d:') && ctx.admin)
        await ctx.clearAdminFlow();
    if (data === 'home')
        return ctx.screen(welcome, mainMenu);
    if (data === 'rules') {
        return ctx.screen('ПРАВИЛА\n\nПодавайте заявки на футболистов виртуальных лиг. Укажите имя и фамилию игрока и ссылку на Telegram-канал его карьеры.\n\nДля подачи нужна подписка на @TimohaIntex. Один пользователь может подать до трёх заявок за час. Повторная заявка с тем же именем и ссылкой не принимается.', [menuButton]);
    }
    if (data === 'about') {
        return ctx.screen('О ПРОЕКТЕ\n\nRatePlayer (RP) — сервис оценки футболистов виртуальных футбольных лиг. Администратор рассматривает карьеру игрока, выставляет рейтинг и оставляет комментарий.', [menuButton]);
    }
    if (data === 'submit')
        return openDraft(ctx);
    const mine = /^mine:(\d{1,8})$/.exec(data);
    if (mine)
        return history(ctx, Number(mine[1]));
    const detail = /^p:(\d+):(\d{1,8})$/.exec(data);
    if (detail) {
        const app = await ctx.db.prepare('SELECT * FROM applications WHERE id = ? AND user_id = ?')
            .bind(Number(detail[1]), ctx.id).first();
        return ctx.screen(app ? applicationView(app, false) : 'Заявка недоступна.', [[button('К списку заявок', `mine:${detail[2]}`)], menuButton]);
    }
    const action = /^d:(cancel|edit|confirm):([a-f0-9-]{36})$/.exec(data);
    if (!action)
        return ctx.screen('Кнопка устарела. Откройте главное меню.', [menuButton]);
    const draft = await getDraft(ctx);
    if (!draft || draft.nonce !== action[2]) {
        return ctx.screen('Черновик изменился или уже отправлен.', [[button('Отправить игрока', 'submit')], menuButton]);
    }
    if (action[1] === 'cancel') {
        await ctx.db.prepare('DELETE FROM drafts WHERE user_id = ? AND nonce = ?').bind(ctx.id, draft.nonce).run();
        return ctx.screen('Заявка отменена.', mainMenu);
    }
    if (draft.step !== 'preview')
        return ctx.screen(...draftView(draft));
    if (action[1] === 'edit') {
        const nonce = crypto.randomUUID();
        await ctx.db.prepare("UPDATE drafts SET step = 'name', nonce = ? WHERE user_id = ?")
            .bind(nonce, ctx.id).run();
        return ctx.screen(...draftView({ ...draft, step: 'name', nonce }));
    }
    return confirmDraft(ctx, draft);
}
async function playerText(ctx, text) {
    const draft = await getDraft(ctx);
    if (!draft)
        return ctx.screen('Выберите действие в главном меню.', mainMenu);
    const [prompt, keyboard] = draftView(draft);
    if (draft.step === 'preview')
        return ctx.screen(prompt, keyboard);
    const value = draft.step === 'name' ? playerName(text) : careerLink(text);
    if (!value) {
        const instruction = draft.step === 'name'
            ? 'Укажите имя и фамилию буквами, например Ким Санчес.'
            : 'Нужна прямая ссылка на канал или ссылка-приглашение Telegram, например https://t.me/playercareer.';
        return ctx.screen(instruction, keyboard);
    }
    const nonce = crypto.randomUUID();
    const next = draft.step === 'name'
        ? { ...draft, step: 'link', name: value, nonce }
        : { ...draft, step: 'preview', career_url: value, nonce };
    await ctx.db.prepare('UPDATE drafts SET step = ?, name = ?, career_url = ?, nonce = ? WHERE user_id = ?')
        .bind(next.step, next.name, next.career_url, nonce, ctx.id).run();
    return ctx.screen(...draftView(next));
}
function getDraft(ctx) {
    return ctx.db.prepare('SELECT * FROM drafts WHERE user_id = ?').bind(ctx.id).first();
}
async function verifySubscription(ctx, draft) {
    let member;
    try {
        member = await ctx.telegram.call('getChatMember', { chat_id: REQUIRED_CHANNEL, user_id: ctx.id });
    }
    catch (error) {
        logError(error);
        await ctx.screen('Сейчас не удалось проверить подписку. Попробуйте ещё раз чуть позже.', subscription(REQUIRED_CHANNEL, draft));
        return false;
    }
    if (['member', 'administrator', 'creator'].includes(member.status) ||
        (member.status === 'restricted' && member.is_member === true))
        return true;
    await ctx.screen('Для подачи заявки подпишитесь на канал @TimohaIntex.', subscription(REQUIRED_CHANNEL, draft));
    return false;
}
async function openDraft(ctx) {
    const existing = await getDraft(ctx);
    if (!(await verifySubscription(ctx, existing)))
        return;
    if (existing)
        return ctx.screen(...draftView(existing));
    const draft = { step: 'name', name: null, career_url: null, nonce: crypto.randomUUID() };
    await ctx.db.prepare('INSERT INTO drafts (user_id, step, nonce) VALUES (?, ?, ?)')
        .bind(ctx.id, draft.step, draft.nonce).run();
    return ctx.screen(...draftView(draft));
}
async function confirmDraft(ctx, draft) {
    if (!draft.name || !draft.career_url)
        return openDraft(ctx);
    if (!(await verifySubscription(ctx, draft)))
        return;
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
  `).bind(draft.name, key, draft.career_url, draft.career_url, chat, ctx.id, ctx.id, key, draft.career_url).first();
    if (!app) {
        const duplicate = await ctx.db.prepare(`
      SELECT id FROM applications WHERE user_id = ? AND name_key = ? AND career_key = ?
    `).bind(ctx.id, key, draft.career_url).first('id');
        if (duplicate) {
            return ctx.screen(`Такая заявка уже есть (${number(duplicate)}).`, [
                [button('Открыть заявку', `p:${duplicate}:0`)], ...keyboard,
            ]);
        }
        const blocked = await ctx.db.prepare('SELECT blocked FROM users WHERE id = ?').bind(ctx.id).first('blocked');
        return ctx.screen(blocked ? 'Доступ к боту ограничен.' : 'Достигнут лимит: три заявки в час. Черновик сохранён.', keyboard);
    }
    ctx.queued = true;
    await ctx.db.prepare('DELETE FROM drafts WHERE user_id = ? AND nonce = ?').bind(ctx.id, draft.nonce).run();
    return ctx.screen(`Заявка ${number(app.id)} принята. Статус: ожидает оценки.`, [
        [button('Открыть заявку', `p:${app.id}:0`)], menuButton,
    ]);
}
async function history(ctx, page) {
    const { results } = await ctx.db.prepare('SELECT id, player_name, status FROM applications WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?')
        .bind(ctx.id, PAGE_SIZE + 1, page * PAGE_SIZE).all();
    const keys = results.slice(0, PAGE_SIZE).map(app => [button(`${number(app.id)} · ${app.player_name}`.slice(0, 64), `p:${app.id}:${page}`)]);
    const nav = pagination(page, results.length, 'mine');
    const body = results.slice(0, PAGE_SIZE).map(a => `${number(a.id)} · ${a.player_name} · ${labels[a.status]}`).join('\n');
    return ctx.screen('МОИ ЗАЯВКИ\n\n' + (body || 'На этой странице нет заявок.'), [...keys, ...nav, menuButton]);
}
function pagination(page, count, prefix) {
    const nav = [];
    if (page > 0)
        nav.push(button('Назад', `${prefix}:${page - 1}`));
    if (count > PAGE_SIZE)
        nav.push(button('Далее', `${prefix}:${page + 1}`));
    return nav.length ? [nav] : [];
}

// Администрирование
const listTitles = {
    all: 'ВСЕ ЗАЯВКИ',
    pending: 'НЕОБРАБОТАННЫЕ ЗАЯВКИ',
    rated: 'ОЦЕНЁННЫЕ ИГРОКИ',
    rejected: 'ОТКЛОНЁННЫЕ ЗАЯВКИ',
    edit: 'ИЗМЕНЕНИЕ ОЦЕНКИ',
    search: 'ПОИСК ИГРОКА',
};
async function openAdmin(ctx) {
    if (!ctx.admin)
        return;
    await ctx.clearAdminFlow();
    return ctx.screen('RATEPLAYER | АДМИН-ПАНЕЛЬ', adminMenu);
}
async function setChat(ctx, chat) {
    if (!ctx.admin)
        return;
    if (chat.type === 'private')
        return chatHelp(ctx);
    if (!isPrivateGroup(chat)) {
        await ctx.telegram.send(chat.id, 'Для заявок требуется закрытая группа.');
        return;
    }
    await saveApplicationChat(ctx, chat.id);
    await ctx.telegram.send(chat.id, 'Чат привязан к RatePlayer. Новые заявки будут поступать сюда.');
}
function isPrivateGroup(chat) {
    return ['group', 'supergroup'].includes(chat.type) && !chat.username && !chat.active_usernames?.length;
}
async function saveApplicationChat(ctx, id) {
    await ctx.db.prepare(`
    INSERT INTO settings (key, value) VALUES ('application_chat', ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value
  `).bind(String(id)).run();
}
async function requestApplicationChat(ctx) {
    const requestId = crypto.getRandomValues(new Int32Array(1))[0];
    await saveFlow(ctx, 'pick_application_chat', { body: String(requestId) });
    await ctx.telegram.call('sendMessage', {
        chat_id: ctx.id,
        text: 'Нажмите «Выбрать закрытую группу» внизу и выберите группу, в которую уже добавлен бот.',
        reply_markup: {
            keyboard: [[{
                text: 'Выбрать закрытую группу',
                request_chat: {
                    request_id: requestId,
                    chat_is_channel: false,
                    chat_has_username: false,
                    bot_is_member: true,
                },
            }]],
            resize_keyboard: true,
            one_time_keyboard: true,
        },
    });
}
async function receiveApplicationChat(ctx, shared) {
    if (!ctx.admin) return;
    const flow = await getAdminFlow(ctx);
    if (flow?.step !== 'pick_application_chat' || flow.body !== String(shared.request_id)) return;
    if (!Number.isSafeInteger(shared.chat_id) || shared.chat_id >= 0) return;
    const choices = [[button('Выбрать группу', 'a:chatpick')], adminButton];
    let chat;
    try {
        chat = await ctx.telegram.call('getChat', { chat_id: shared.chat_id });
    } catch (error) {
        logError(error);
        return ctx.screen('Бот не смог открыть эту группу. Проверьте, что он в ней состоит, и выберите её снова.', choices);
    }
    if (!chat || chat.id !== shared.chat_id || !isPrivateGroup(chat)) {
        return ctx.screen('Для заявок выберите закрытую группу, в которую добавлен бот.', choices);
    }
    await saveApplicationChat(ctx, chat.id);
    await ctx.clearAdminFlow();
    await ctx.telegram.call('sendMessage', {
        chat_id: ctx.id,
        text: `Чат «${chat.title ?? chat.id}» привязан к RatePlayer. Новые заявки будут поступать туда.`,
        reply_markup: { remove_keyboard: true },
    });
    return chatHelp(ctx);
}
async function adminCallback(ctx, data, chat) {
    if (!ctx.admin)
        return ctx.answer('Только администратор RatePlayer.', true);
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
        if (chat.type !== 'private')
            await ctx.answer('Продолжите в личных сообщениях с RatePlayer.');
        else
            await ctx.answer();
        return beginReview(ctx, app, review[1], chat.type !== 'private');
    }
    if (chat.type !== 'private')
        return ctx.answer('Откройте /admin в личных сообщениях.', true);
    await ctx.answer();
    if (data === 'admin')
        return openAdmin(ctx);
    if (data === 'a:chat')
        return chatHelp(ctx);
    if (data === 'a:chatpick')
        return requestApplicationChat(ctx);
    if (data === 'a:stats')
        return statistics(ctx);
    const start = /^a:(search|broadcast|block|unblock)$/.exec(data);
    if (start) {
        const prompts = {
            search: 'Введите имя, фамилию или часть имени игрока.',
            broadcast: 'Введите текст рассылки (до 3500 символов). Бот покажет его перед отправкой.',
            block: 'Введите Telegram ID пользователя, которого нужно заблокировать.',
            unblock: 'Введите Telegram ID пользователя, которого нужно разблокировать.',
        };
        const flow = await saveFlow(ctx, start[1]);
        return ctx.screen(prompts[start[1]], flowButtons(flow));
    }
    const list = /^a:list:(all|pending|rated|rejected):(\d{1,8})$/.exec(data);
    if (list)
        return adminList(ctx, list[1], Number(list[2]));
    const editList = /^a:editlist:(\d{1,8})$/.exec(data);
    if (editList)
        return adminList(ctx, 'edit', Number(editList[1]));
    const searchPage = /^a:find:(\d{1,8})$/.exec(data);
    if (searchPage) {
        const flow = await getAdminFlow(ctx);
        if (flow?.step !== 'search_results' || !flow.body)
            return ctx.screen('Введите запрос через «Поиск игрока».', [adminButton]);
        return adminList(ctx, 'search', Number(searchPage[1]), flow.body);
    }
    const view = /^a:view:(\d+):(all|pending|rated|rejected|edit|search):(\d{1,8})$/.exec(data);
    if (view) {
        const app = await getApplication(ctx, Number(view[1]));
        return detail(ctx, app, [[button('К списку', `${listPrefix(view[2])}:${view[3]}`)], adminButton]);
    }
    const retry = /^a:retry:(\d+)$/.exec(data);
    if (retry)
        return retryApplication(ctx, Number(retry[1]));
    const action = /^a:(cancel|commit):([a-f0-9-]{36})$/.exec(data);
    if (!action)
        return ctx.screen('Кнопка устарела. Откройте админ-панель.', [adminButton]);
    const flow = await getAdminFlow(ctx);
    if (!flow || flow.nonce !== action[2]) {
        return ctx.screen('Действие уже завершено или изменилось.', [adminButton]);
    }
    if (action[1] === 'cancel')
        return openAdmin(ctx);
    if (flow.step === 'review_confirm')
        return finishReview(ctx, flow);
    if (flow.step === 'broadcast_confirm')
        return sendBroadcast(ctx, flow);
    return ctx.screen('Заполните данные перед подтверждением.', flowButtons(flow));
}
async function adminText(ctx, input) {
    if (!ctx.admin)
        return false;
    const flow = await getAdminFlow(ctx);
    if (!flow)
        return false;
    const text = input.trim();
    if (flow.step === 'search' || flow.step === 'search_results') {
        if (!text || text.length > 90) {
            await ctx.screen('Введите поисковый запрос до 90 символов.', flowButtons(flow));
        }
        else {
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
        }
        else {
            const next = await saveFlow(ctx, 'broadcast_confirm', { body: text });
            const count = await ctx.db.prepare('SELECT count(*) AS n FROM users WHERE blocked = 0 AND started = 1').first('n');
            await ctx.screen(`ПРЕДПРОСМОТР РАССЫЛКИ\n\nПолучателей: ${count}\n\n${text}`, confirmButtons(next));
        }
        return true;
    }
    if (flow.step === 'review_rating') {
        if (!/^(?:[1-9]|[1-9][0-9])$/.test(text)) {
            await ctx.screen('Введите целое число от 1 до 99.', flowButtons(flow));
        }
        else {
            const next = await saveFlow(ctx, 'review_note', { ...flow, rating: Number(text) });
            await ctx.screen('Введите комментарий к оценке (до 1500 символов).', flowButtons(next));
        }
        return true;
    }
    if (flow.step === 'review_note') {
        if (!text || text.length > 1500) {
            await ctx.screen('Введите текст от 1 до 1500 символов.', flowButtons(flow));
        }
        else {
            const app = await getApplication(ctx, flow.application_id);
            if (!app || app.version !== flow.version) {
                await ctx.clearAdminFlow();
                await ctx.screen('Заявка уже изменилась. Откройте её заново.', [adminButton]);
            }
            else {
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
function getApplication(ctx, id) {
    return ctx.db.prepare('SELECT * FROM applications WHERE id = ?').bind(id).first();
}
function getAdminFlow(ctx) {
    return ctx.db.prepare('SELECT * FROM admin_flow WHERE user_id = ?').bind(ctx.id).first();
}
async function saveFlow(ctx, step, values = {}) {
    const flow = {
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
function flowButtons(flow) {
    return [[button('Отменить', `a:cancel:${flow.nonce}`)], adminButton];
}
function confirmButtons(flow) {
    return [[button('Подтвердить', `a:commit:${flow.nonce}`), button('Отменить', `a:cancel:${flow.nonce}`)], adminButton];
}
async function beginReview(ctx, app, mode, fromGroup) {
    const allowed = mode === 'edit' ? 'rated' : 'pending';
    if (!app || app.status !== allowed) {
        return ctx.screen('Заявка недоступна для этого действия.', [adminButton], fromGroup);
    }
    const step = mode === 'reject' ? 'review_note' : 'review_rating';
    const flow = await saveFlow(ctx, step, { application_id: app.id, version: app.version, mode });
    const prompt = mode === 'reject' ? 'Введите причину отклонения (до 1500 символов).' : 'Введите рейтинг от 1 до 99.';
    return ctx.screen(`Заявка ${number(app.id)} · ${app.player_name}\n\n${prompt}`, flowButtons(flow), fromGroup);
}
async function finishReview(ctx, flow) {
    if (!flow.body || !flow.mode || (flow.mode !== 'reject' && flow.rating === null))
        return openAdmin(ctx);
    const status = flow.mode === 'reject' ? 'rejected' : 'rated';
    const previous = flow.mode === 'edit' ? 'rated' : 'pending';
    const result = await ctx.db.prepare(`
    UPDATE applications SET status = ?, rating = ?, note = ?, version = version + 1
    WHERE id = ? AND version = ? AND status = ? RETURNING *
  `).bind(status, flow.rating, flow.body, flow.application_id, flow.version, previous).first();
    if (result)
        ctx.queued = true;
    await ctx.clearAdminFlow();
    if (!result)
        return ctx.screen('Заявка уже обработана или изменилась.', [adminButton]);
    return detail(ctx, result, [adminButton]);
}
function listPrefix(mode) {
    if (mode === 'edit')
        return 'a:editlist';
    if (mode === 'search')
        return 'a:find';
    return `a:list:${mode}`;
}
async function adminList(ctx, mode, page, query) {
    if (mode !== 'search')
        await ctx.clearAdminFlow();
    const status = mode === 'edit' ? 'rated' : mode;
    const where = mode === 'search' ? 'WHERE instr(name_key, ?) > 0' : mode === 'all' ? '' : 'WHERE status = ?';
    const args = mode === 'search' ? [nameKey(query ?? '')] : mode === 'all' ? [] : [status];
    const { results } = await ctx.db.prepare(`SELECT id, player_name, status FROM applications ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
        .bind(...args, PAGE_SIZE + 1, page * PAGE_SIZE).all();
    const shown = results.slice(0, PAGE_SIZE);
    const keys = shown.map(app => [
        button(`${number(app.id)} · ${app.player_name} · ${labels[app.status]}`.slice(0, 64), `a:view:${app.id}:${mode}:${page}`),
    ]);
    return ctx.screen(`${listTitles[mode]}${query ? `\nЗапрос: ${query}` : ''}\n\n${shown.length ? 'Выберите заявку.' : 'На этой странице нет заявок.'}`, [
        ...keys, ...pagination(page, results.length, listPrefix(mode)), ...(mode === 'search' ? [[button('Новый поиск', 'a:search')]] : []), adminButton,
    ]);
}
async function detail(ctx, app, back) {
    if (!app)
        return ctx.screen('Заявка не найдена.', back);
    const failed = await ctx.db.prepare("SELECT id FROM outbox WHERE application_id = ? AND kind = 'application' AND state = 'failed'")
        .bind(app.id).first('id');
    const retry = failed ? [[button('Повторить отправку в чат', `a:retry:${app.id}`)]] : [];
    const notice = failed ? '\n\nКарточка не доставлена в закрытый чат.' : '';
    return ctx.screen(applicationView(app, true) + notice, [...reviewButtons(app), ...retry, ...back]);
}
async function retryApplication(ctx, id) {
    const chat = await ctx.applicationChat();
    if (!/^-[1-9]\d{0,15}$/.test(chat))
        return chatHelp(ctx);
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
async function chatHelp(ctx) {
    await ctx.clearAdminFlow();
    const chat = await ctx.applicationChat();
    return ctx.screen(`ЗАКРЫТЫЙ ЧАТ ЗАЯВОК\n\n${chat ? `Привязан чат ${chat}.` : 'Чат ещё не привязан.'}\n\nДобавьте бота в закрытую группу, затем нажмите «Выбрать группу». Новые заявки будут поступать туда.`, [[button('Выбрать группу', 'a:chatpick')], adminButton]);
}
async function changeBlock(ctx, flow, input) {
    const id = Number(input);
    if (!/^[1-9]\d{0,15}$/.test(input) || !Number.isSafeInteger(id) || id === ctx.id) {
        return ctx.screen('Укажите числовой Telegram ID пользователя. Учётная запись администратора защищена.', flowButtons(flow));
    }
    const blocked = flow.step === 'block';
    const target = await ctx.db.prepare(`
    INSERT INTO users (id, blocked) VALUES (?, ?)
    ON CONFLICT (id) DO UPDATE SET blocked = excluded.blocked RETURNING id
  `).bind(id, Number(blocked)).first('id');
    await ctx.clearAdminFlow();
    return ctx.screen(`Пользователь ${target} ${blocked ? 'заблокирован' : 'разблокирован'}.`, [adminButton]);
}
async function sendBroadcast(ctx, flow) {
    if (!flow.body)
        return openAdmin(ctx);
    const result = await ctx.db.batch([
        ctx.db.prepare(`
      INSERT INTO broadcasts (body, max_user_id)
      SELECT body, (SELECT coalesce(max(id), 0) FROM users WHERE started = 1) FROM admin_flow
      WHERE user_id = ? AND nonce = ? AND step = 'broadcast_confirm' RETURNING id
    `).bind(ctx.id, flow.nonce),
        ctx.db.prepare('DELETE FROM admin_flow WHERE user_id = ? AND nonce = ?').bind(ctx.id, flow.nonce),
    ]);
    const id = result[0].results[0]?.id;
    if (!id)
        return ctx.screen('Рассылка уже подтверждена или отменена.', [adminButton]);
    ctx.queued = true;
    return ctx.screen(`Рассылка ${number(id)} поставлена в очередь. Прогресс доступен в «Статистике пользователей».`, [
        [button('Статистика пользователей', 'a:stats')], adminButton,
    ]);
}
async function statistics(ctx) {
    await ctx.clearAdminFlow();
    const [counts, apps, delivery, broadcasts] = await Promise.all([
        ctx.db.prepare('SELECT count(*) AS total, coalesce(sum(blocked), 0) AS blocked FROM users WHERE started = 1')
            .first(),
        ctx.db.prepare('SELECT status, count(*) AS n FROM applications GROUP BY status').all(),
        ctx.db.prepare("SELECT count(*) AS n FROM outbox WHERE state = 'failed' AND kind = 'application'").first('n'),
        ctx.db.prepare(`
      SELECT b.id, b.expanded,
        count(CASE o.state WHEN 'sent' THEN 1 END) AS sent,
        count(CASE o.state WHEN 'failed' THEN 1 END) AS failed,
        count(CASE o.state WHEN 'pending' THEN 1 END) AS pending,
        count(CASE o.state WHEN 'skipped' THEN 1 END) AS skipped
      FROM (SELECT id, expanded FROM broadcasts ORDER BY id DESC LIMIT 5) b
      LEFT JOIN outbox o ON o.broadcast_id = b.id GROUP BY b.id ORDER BY b.id DESC
    `).all(),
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

// Очередь доставки
async function expandBroadcasts(env) {
    const job = await env.DB.prepare('SELECT id, cursor, max_user_id, created_at FROM broadcasts WHERE expanded = 0 ORDER BY id LIMIT 1').first();
    if (!job)
        return;
    const { results } = await env.DB.prepare(`
    SELECT id FROM users WHERE started = 1 AND blocked = 0 AND id > ? AND id <= ? AND created_at <= ?
    ORDER BY id LIMIT 100`).bind(job.cursor, job.max_user_id, job.created_at).all();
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
async function deliver(env, limit = 12) {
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
  `).bind(token, limit).all();
    for (const job of results.sort((a, b) => a.id - b.id)) {
        try {
            const state = await deliverOne(db, telegram, job);
            await db.prepare('UPDATE outbox SET state = ?, lease = NULL, last_error = NULL WHERE id = ? AND lease = ?')
                .bind(state, job.id, token).run();
        }
        catch (error) {
            const code = error instanceof TelegramError ? error.code : 503;
            const attempts = job.attempts + 1;
            const delay = Math.max(Math.min(60 * 2 ** (attempts - 1), 3600), error instanceof TelegramError ? error.retryAfter : 0);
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
async function deliverOne(db, telegram, job) {
    if (job.kind === 'broadcast') {
        const blocked = await db.prepare('SELECT blocked FROM users WHERE id = ?').bind(job.target).first('blocked');
        if (blocked !== 0)
            return 'skipped';
    }
    if (job.kind === 'broadcast' || job.kind === 'result') {
        if (!job.body)
            return 'skipped';
        await telegram.send(job.target, job.body);
        return 'sent';
    }
    const app = await db.prepare('SELECT * FROM applications WHERE id = ?').bind(job.application_id).first();
    if (!app)
        return 'skipped';
    const message = applicationView(app, true);
    const keyboard = reviewButtons(app);
    if (job.kind === 'application') {
        if (app.admin_message_id)
            return 'sent';
        const sent = await telegram.send(job.target, message, keyboard);
        await db.prepare('UPDATE applications SET admin_message_id = ? WHERE id = ? AND admin_message_id IS NULL')
            .bind(sent.message_id, app.id).run();
    }
    else if (app.admin_message_id) {
        try {
            await telegram.edit(job.target, app.admin_message_id, message, keyboard);
        }
        catch (error) {
            if (!unchanged(error))
                throw error;
        }
    }
    return 'sent';
}

// Первоначальная настройка и приём обновлений
const secretHeader = 'X-Telegram-Bot-Api-Secret-Token';
const secretPattern = /^[A-Za-z0-9_-]{24,256}$/;
const response = (body = 'OK', status = 200) => new Response(body, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});
const schemaChecks = new WeakMap();

export default {
    async fetch(request, env, execution) {
        const url = new URL(request.url);
        if (url.pathname === '/' && request.method === 'GET') {
            return new Response(null, { status: 302, headers: { Location: '/setup', 'Cache-Control': 'no-store' } });
        }
        if (url.pathname === '/setup') {
            if (url.protocol !== 'https:') return response('Use HTTPS', 400);
            return handleSetup(request, url, env);
        }
        if (url.pathname !== '/webhook') return response('Not found', 404);
        if (request.method !== 'POST') return response('Method not allowed', 405);
        if (!validSecret(env.WEBHOOK_SECRET, request.headers.get(secretHeader))) return response('Forbidden', 403);
        if (!env.BOT_TOKEN || !env.DB) return response('Worker configuration error', 503);

        try {
            const body = await readText(request, 131_072);
            if (body === null) return response('Request too large', 413);
            let update;
            try {
                update = JSON.parse(body);
            } catch {
                return response('Invalid JSON', 400);
            }
            if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) return response('Invalid update', 400);
            await ensureSchema(env.DB);
            return await processUpdate(env, update, execution);
        } catch (error) {
            logError(error);
            return response('Try again', 503);
        }
    },
    async scheduled(_controller, env) {
        if (!env.BOT_TOKEN || !env.DB) return;
        await ensureSchema(env.DB);
        await processQueue(env);
        await env.DB.batch([
            env.DB.prepare('DELETE FROM processed_updates WHERE created_at < unixepoch() - 172800'),
            env.DB.prepare('DELETE FROM user_leases WHERE expires_at < unixepoch()'),
        ]);
    },
};

function ensureSchema(db) {
    let check = schemaChecks.get(db);
    if (!check) {
        check = (async () => {
            const ready = await db.prepare(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rateplayer_schema_v1'"
            ).first();
            if (!ready) {
                // D1 выполняет batch как транзакцию. Таблица-маркер создаётся последней.
                await db.batch(schemaV1.map(statement => db.prepare(statement)));
            }
        })().catch(error => {
            schemaChecks.delete(db);
            throw error;
        });
        schemaChecks.set(db, check);
    }
    return check;
}

async function processQueue(env, limit) {
    await expandBroadcasts(env);
    await deliver(env, limit);
}

function validSecret(expected, received) {
    if (!received || !secretPattern.test(expected ?? '') || expected.length !== received.length) return false;
    const encoder = new TextEncoder();
    const supplied = encoder.encode(received);
    const trusted = encoder.encode(expected);
    return supplied.byteLength === trusted.byteLength && crypto.subtle.timingSafeEqual(trusted, supplied);
}

async function readText(request, limit) {
    if (Number(request.headers.get('Content-Length')) > limit) return null;
    if (!request.body) return '';
    const reader = request.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = '';
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return text + decoder.decode();
            size += value.byteLength;
            if (size > limit) {
                await reader.cancel().catch(() => {});
                return null;
            }
            text += decoder.decode(value, { stream: true });
        }
    } finally {
        reader.releaseLock();
    }
}

async function handleSetup(request, url, env) {
    if (request.method === 'GET') return setupPage();
    if (request.method !== 'POST') return response('Method not allowed', 405);

    const origin = request.headers.get('Origin');
    if ((origin && origin !== url.origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site') {
        return setupPage('Откройте страницу настройки по адресу вашего Worker и повторите попытку.', 403);
    }
    if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) {
        return setupPage('Отправьте секрет через форму на этой странице.', 415);
    }

    let body;
    try {
        body = await readText(request, 2048);
    } catch {
        return setupPage('Не удалось прочитать форму. Повторите попытку.', 400);
    }
    if (body === null) return setupPage('Значение в форме слишком длинное.', 413);
    const secrets = new URLSearchParams(body).getAll('secret');
    if (secrets.length !== 1 || !validSecret(env.WEBHOOK_SECRET, secrets[0])) {
        return setupPage('Секрет не принят. Проверьте значение WEBHOOK_SECRET в настройках Worker.', 403);
    }
    if (!env.DB || !env.BOT_TOKEN) {
        return setupPage('Подключите базу D1 с именем привязки DB и добавьте секрет BOT_TOKEN.', 503);
    }

    try {
        await ensureSchema(env.DB);
    } catch (error) {
        logError(error);
        return setupPage('Не удалось подготовить базу D1. Проверьте привязку DB и повторите попытку.', 503);
    }
    try {
        const telegram = new Telegram(env.BOT_TOKEN);
        await telegram.call('setMyName', { name: 'RatePlayer' });
        await telegram.call('setMyCommands', {
            commands: [{ command: 'start', description: 'Открыть главное меню' }],
            scope: { type: 'all_private_chats' },
        });
        await telegram.call('setWebhook', {
            url: new URL('/webhook', url.origin).href,
            secret_token: env.WEBHOOK_SECRET,
            allowed_updates: ['message', 'callback_query'],
            max_connections: 8,
        });
    } catch (error) {
        logError(error);
        const message = error instanceof TelegramError && (error.code === 401 || error.code === 404)
            ? 'Telegram не принял токен или адрес Worker. Проверьте секрет BOT_TOKEN и адрес .workers.dev.'
            : 'Telegram не подтвердил настройку webhook. Подождите немного и повторите попытку.';
        return setupPage(message, 502);
    }
    return setupPage('Webhook подключён, база D1 готова. Откройте бота и отправьте /start.', 200, true);
}

function setupPage(message = '', status = 200, complete = false) {
    const nonce = crypto.randomUUID();
    // Сообщения на этой странице заранее заданы в коде. Введённый секрет не попадает в HTML.
    const form = complete ? '' : `
      <form action="/setup" method="post">
        <label for="secret">WEBHOOK_SECRET</label>
        <input id="secret" name="secret" type="password" inputmode="text" autocomplete="off"
          autocapitalize="none" autocorrect="off" spellcheck="false" minlength="24" maxlength="256"
          pattern="[A-Za-z0-9_\\-]{24,256}" required>
        <button type="submit">Подключить webhook</button>
      </form>
      <details>
        <summary>Создать WEBHOOK_SECRET</summary>
        <p>Скопируйте сгенерированное значение в секрет Worker с именем WEBHOOK_SECRET,
          сохраните изменения в Cloudflare и вставьте то же значение в форму выше.</p>
        <label for="generated">Новый секрет</label>
        <input id="generated" type="text" readonly spellcheck="false" autocomplete="off">
        <button type="button" id="generate">Сгенерировать</button>
        <button type="button" id="copy" hidden>Скопировать</button>
        <span id="copy-status" role="status"></span>
      </details>
      <script nonce="${nonce}">
        const value = document.getElementById('generated');
        const copy = document.getElementById('copy');
        const status = document.getElementById('copy-status');
        document.getElementById('generate').addEventListener('click', () => {
          const bytes = crypto.getRandomValues(new Uint8Array(32));
          value.value = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
          copy.hidden = false;
          status.textContent = '';
        });
        copy.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(value.value);
            status.textContent = 'Скопировано';
          } catch {
            value.focus();
            value.select();
            status.textContent = 'Скопируйте выделенный текст.';
          }
        });
      </script>`;
    return new Response(`<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>RatePlayer · Настройка webhook</title>
  <style nonce="${nonce}">
    :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
    body { margin: 0; padding: 24px 16px; line-height: 1.5; }
    main { max-width: 36rem; margin: 0 auto; }
    h1 { font-size: 1.6rem; }
    label { display: block; margin-top: .75rem; font-weight: 600; }
    input, button { box-sizing: border-box; font: inherit; min-height: 44px; border: 1px solid; border-radius: .5rem; padding: .5rem .75rem; }
    input { width: 100%; font-size: 16px; }
    button { margin-top: .75rem; cursor: pointer; }
    details { margin-top: 1.5rem; }
    summary { cursor: pointer; }
    .notice { border: 1px solid; border-radius: .5rem; padding: .75rem; }
  </style>
</head>
<body><main>
  <h1>Настройка RatePlayer</h1>
  ${message ? `<p class="notice" role="${status >= 400 ? 'alert' : 'status'}">${message}</p>` : ''}
  ${form}
</main></body>
</html>`, {
        status,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            // Preserve Origin on same-origin form submissions without sending a referrer to other sites.
            'Referrer-Policy': 'same-origin',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'X-Robots-Tag': 'noindex, nofollow',
            'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
        },
    });
}

async function processUpdate(env, update, execution) {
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
    if (!privateChat && !(group && (callback || command === 'setchat')))
        return response();
    const db = env.DB;
    const lease = crypto.randomUUID();
    const acquired = await db.prepare(`
    INSERT INTO user_leases (user_id, token, expires_at)
      SELECT ?, ?, unixepoch() + 90 WHERE NOT EXISTS (SELECT 1 FROM processed_updates WHERE id = ?)
    ON CONFLICT (user_id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
      WHERE user_leases.expires_at < unixepoch()
    RETURNING token
  `).bind(actor.id, lease, update.update_id).first('token');
    if (!acquired) {
        const done = await db.prepare('SELECT 1 AS done FROM processed_updates WHERE id = ?')
            .bind(update.update_id).first('done');
        return done ? response() : response('Try again', 503);
    }
    const admin = actor.id === ADMIN_ID;
    let ctx;
    try {
        const user = privateChat ? await db.prepare(`
      INSERT INTO users (id, username, started, window_count)
      VALUES (?, ?, 1, 1)
      ON CONFLICT (id) DO UPDATE SET username = excluded.username, started = 1, last_seen = unixepoch(),
        window_count = CASE WHEN users.window_start <= unixepoch() - 10 THEN 1 ELSE min(users.window_count + 1, 30) END,
        window_start = CASE WHEN users.window_start <= unixepoch() - 10 THEN unixepoch() ELSE users.window_start END
      RETURNING id, blocked, menu_id, window_count
    `).bind(actor.id, actor.username ?? null).first() :
            admin ? await db.prepare('SELECT id, blocked, menu_id, window_count FROM users WHERE id = ? AND started = 1')
                .bind(actor.id).first() : null;
        ctx = new BotContext(env, actor, user, callback);
        await route(ctx, chat, privateChat, input, command, message.chat_shared);
        await db.prepare('INSERT INTO processed_updates (id) VALUES (?) ON CONFLICT DO NOTHING')
            .bind(update.update_id).run();
        return response();
    }
    finally {
        if (ctx?.queued)
            execution.waitUntil(processQueue(env, 4).catch(logError));
        await db.prepare('DELETE FROM user_leases WHERE user_id = ? AND token = ?').bind(actor.id, lease).run();
    }
}
async function route(ctx, chat, privateChat, input, command, sharedChat) {
    const callback = ctx.callback;
    if (callback) {
        const data = typeof callback.data === 'string' ? callback.data : '';
        if (data === 'admin' || data.startsWith('a:'))
            return adminCallback(ctx, data, chat);
        if (!privateChat)
            return ctx.answer();
        if (ctx.user?.blocked && !ctx.admin)
            return ctx.answer('Доступ к боту ограничен.', true);
        if (!ctx.admin && ctx.user && ctx.user.window_count > 18)
            return ctx.answer('Слишком часто. Попробуйте через несколько секунд.');
        await ctx.answer();
        return playerCallback(ctx, data);
    }
    if (command === 'setchat' && ctx.admin)
        return setChat(ctx, chat);
    if (!privateChat)
        return;
    if (sharedChat)
        return receiveApplicationChat(ctx, sharedChat);
    if (ctx.user?.blocked && !ctx.admin) {
        if (ctx.user.window_count === 1)
            return ctx.screen('Доступ к боту ограничен.', [], true);
        return;
    }
    if (!ctx.admin && ctx.user && ctx.user.window_count > 18) {
        if (ctx.user.window_count === 19)
            return ctx.screen('Слишком много действий. Попробуйте через несколько секунд.', mainMenu);
        return;
    }
    if (command === 'start') {
        if (ctx.admin)
            await ctx.clearAdminFlow();
        return ctx.screen(welcome, mainMenu, true);
    }
    if (command === 'admin' || command === 'setchat') {
        if (ctx.admin)
            return openAdmin(ctx);
        return ctx.screen('Команда доступна только администратору.', mainMenu);
    }
    if (!input)
        return ctx.telegram.send(ctx.id, 'Пожалуйста, отправьте текстовое сообщение.');
    if (input.startsWith('/'))
        return ctx.screen('Используйте /start, чтобы открыть главное меню.', mainMenu);
    try {
        if (ctx.admin && await adminText(ctx, input))
            return;
        return await playerText(ctx, input);
    }
    catch (error) {
        if (error instanceof TelegramError && error.code === 403)
            return;
        throw error;
    }
}

// Схема D1 (применяется автоматически)
const schemaV1 = [
    `CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT,
      blocked INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0, 1)),
      started INTEGER NOT NULL DEFAULT 0 CHECK (started IN (0, 1)),
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      last_seen INTEGER NOT NULL DEFAULT (unixepoch()),
      menu_id INTEGER,
      window_start INTEGER NOT NULL DEFAULT (unixepoch()),
      window_count INTEGER NOT NULL DEFAULT 0
    );`,
    `CREATE TABLE IF NOT EXISTS drafts (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      step TEXT NOT NULL CHECK (step IN ('name', 'link', 'preview')),
      name TEXT,
      career_url TEXT,
      nonce TEXT NOT NULL
    );`,
    `CREATE TABLE IF NOT EXISTS admin_flow (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      step TEXT NOT NULL,
      application_id INTEGER,
      version INTEGER,
      mode TEXT,
      rating INTEGER,
      body TEXT,
      nonce TEXT NOT NULL
    );`,
    `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
    `CREATE TABLE IF NOT EXISTS applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      username TEXT,
      player_name TEXT NOT NULL,
      name_key TEXT NOT NULL,
      career_url TEXT NOT NULL,
      career_key TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      admin_message_id INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'rated', 'rejected')),
      rating INTEGER CHECK (rating BETWEEN 1 AND 99),
      note TEXT,
      version INTEGER NOT NULL DEFAULT 0,
      UNIQUE (user_id, name_key, career_key),
      CHECK (
        (status = 'pending' AND rating IS NULL AND note IS NULL) OR
        (status = 'rated' AND rating IS NOT NULL AND length(note) > 0 AND note IS NOT NULL) OR
        (status = 'rejected' AND rating IS NULL AND length(note) > 0 AND note IS NOT NULL)
      )
    );`,
    `CREATE INDEX IF NOT EXISTS applications_owner ON applications (user_id, id DESC);`,
    `CREATE INDEX IF NOT EXISTS applications_status ON applications (status, id DESC);`,
    `CREATE INDEX IF NOT EXISTS applications_recent ON applications (user_id, created_at);`,
    `CREATE TABLE IF NOT EXISTS broadcasts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      cursor INTEGER NOT NULL DEFAULT 0,
      max_user_id INTEGER NOT NULL,
      expanded INTEGER NOT NULL DEFAULT 0
    );`,
    `CREATE TABLE IF NOT EXISTS outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK (kind IN ('application', 'result', 'sync', 'broadcast')),
      application_id INTEGER REFERENCES applications(id),
      broadcast_id INTEGER REFERENCES broadcasts(id),
      target TEXT NOT NULL,
      body TEXT,
      version INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      ready_at INTEGER NOT NULL DEFAULT (unixepoch()),
      lease TEXT,
      state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'failed', 'skipped')),
      last_error TEXT
    );`,
    `CREATE INDEX IF NOT EXISTS outbox_ready ON outbox (ready_at, id) WHERE state = 'pending';`,
    `CREATE INDEX IF NOT EXISTS outbox_broadcast ON outbox (broadcast_id, state) WHERE broadcast_id IS NOT NULL;`,
    `CREATE INDEX IF NOT EXISTS outbox_application_order ON outbox (kind, application_id, id) WHERE state = 'pending';`,
    `CREATE TRIGGER IF NOT EXISTS application_created AFTER INSERT ON applications
    BEGIN
      INSERT INTO outbox (kind, application_id, target) VALUES ('application', NEW.id, NEW.chat_id);
    END;`,
    `CREATE TRIGGER IF NOT EXISTS application_message_saved AFTER UPDATE OF admin_message_id ON applications
    WHEN NEW.status <> 'pending' AND OLD.admin_message_id IS NULL AND NEW.admin_message_id IS NOT NULL
    BEGIN
      INSERT INTO outbox (kind, application_id, target) VALUES ('sync', NEW.id, NEW.chat_id);
    END;`,
    `CREATE TRIGGER IF NOT EXISTS application_reviewed AFTER UPDATE OF version ON applications
    WHEN NEW.version > OLD.version
    BEGIN
      INSERT INTO outbox (kind, application_id, target, body, version)
        VALUES ('result', NEW.id, CAST(NEW.user_id AS TEXT), NEW.note, NEW.version);
      UPDATE outbox SET body = CASE NEW.status
        WHEN 'rated' THEN CASE OLD.status WHEN 'rated' THEN 'RATEPLAYER | ОЦЕНКА ОБНОВЛЕНА' ELSE 'RATEPLAYER | РЕЗУЛЬТАТ ОЦЕНКИ' END
          || char(10,10) || 'Игрок: ' || NEW.player_name || char(10) || 'Рейтинг: ' || NEW.rating || char(10) || 'Комментарий: ' || NEW.note
        ELSE 'RATEPLAYER | ЗАЯВКА ОТКЛОНЕНА' || char(10,10) || 'Игрок: ' || NEW.player_name || char(10) || 'Причина: ' || NEW.note
        END WHERE id = last_insert_rowid();
      INSERT INTO outbox (kind, application_id, target)
        SELECT 'sync', NEW.id, NEW.chat_id WHERE NEW.admin_message_id IS NOT NULL;
    END;`,
    `CREATE TABLE IF NOT EXISTS processed_updates (
      id INTEGER PRIMARY KEY,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );`,
    `CREATE INDEX IF NOT EXISTS processed_updates_age ON processed_updates (created_at);`,
    `CREATE TABLE IF NOT EXISTS user_leases (
      user_id INTEGER PRIMARY KEY,
      token TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );`,
    `CREATE TABLE IF NOT EXISTS rateplayer_schema_v1 (created_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
];
