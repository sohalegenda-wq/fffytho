import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

const admin = 8481252448;
const player = 11001;
const stranger = 11002;
const group = -1001234567890;
const secret = 'test-webhook-secret-only-0001';
const header = 'X-Telegram-Bot-Api-Secret-Token';
const privateChat = id => ({ id, type: 'private' });
const groupChat = { id: group, type: 'supergroup' };

test('RatePlayer в среде Workers и D1', async t => {
  const calls = [];
  const messages = new Map();
  const membership = new Map();
  let updateId = 1000;
  let messageId = 100;
  let failChatOnce = false;

  const worker = await readFile(new URL('../.wrangler/build/index.js', import.meta.url), 'utf8');
  const mf = new Miniflare(convertV4MiniflareOptions({
    compatibilityDate: '2026-03-17',
    modules: [
      { type: 'ESModule', path: 'test-entry.js', contents: `
        import bot from './bot.js';
        export default {
          fetch(request, env, ctx) {
            if (new URL(request.url).pathname !== '/test-cron') return bot.fetch(request, env, ctx);
            return bot.scheduled({}, env).then(() => new Response('OK'));
          }
        }
      ` },
      { type: 'ESModule', path: 'bot.js', contents: worker },
    ],
    d1Databases: { DB: 'rateplayer-test' },
    bindings: { BOT_TOKEN: 'TEST_ONLY', WEBHOOK_SECRET: secret, ADMIN_ID: String(admin), REQUIRED_CHANNEL: '@TimohaIntex' },
    outboundService: async request => {
      const url = new URL(request.url);
      assert.equal(url.host, 'api.telegram.org');
      const method = url.pathname.split('/').at(-1);
      const args = await request.json();
      calls.push({ method, ...args });
      let result = true;
      if (method === 'getChatMember') {
        assert.equal(args.chat_id, '@TimohaIntex');
        const status = membership.get(args.user_id) ?? 'member';
        if (status === 'error') {
          return Response.json({ ok: false, error_code: 503 }, { status: 503 });
        }
        result = { status };
      }
      if (method === 'sendMessage' || method === 'editMessageText') {
        if (method === 'sendMessage' && Number(args.chat_id) === group && failChatOnce) {
          failChatOnce = false;
          return Response.json({ ok: false, error_code: 503 }, { status: 503 });
        }
        result = { ...args, message_id: args.message_id ?? ++messageId };
        messages.set(`${args.chat_id}:${result.message_id}`, result);
      }
      return Response.json({ ok: true, result });
    },
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const sql = await readFile(new URL('../migrations/0001_initial.sql', import.meta.url), 'utf8');
  const statements = sql.match(/CREATE TRIGGER[\s\S]*?^END;|CREATE (?!TRIGGER)[^;]+;/gm).map(statement => statement.trim());
  await db.batch(statements.map(statement => db.prepare(statement)));

  const makeMessage = (user, text, chat = privateChat(user)) => ({
    update_id: ++updateId,
    message: { message_id: ++messageId, chat, from: { id: user, username: `u${user}` }, text },
  });
  const makeCallback = (user, data, chat, id) => ({
    update_id: ++updateId,
    callback_query: { id: String(updateId), data, from: { id: user, username: `u${user}` }, message: { chat, message_id: id } },
  });
  async function post(update, key = secret) {
    return mf.dispatchFetch('https://rateplayer.example/webhook', {
      method: 'POST',
      headers: { [header]: key },
      body: JSON.stringify(update),
    });
  }
  async function send(update) {
    for (let attempt = 0; attempt < 20; attempt++) {
      const result = await post(update);
      if (result.status !== 503) {
        assert.equal(result.status, 200);
        return;
      }
      await sleep(20);
    }
    assert.fail(`Telegram update returned 503: ${JSON.stringify(update)}`);
  }
  const input = (user, text, chat) => send(makeMessage(user, text, chat));
  const screenId = user => db.prepare('SELECT menu_id FROM users WHERE id = ?').bind(user).first('menu_id');
  const screen = async user => messages.get(`${user}:${await screenId(user)}`);
  const content = async user => (await screen(user)).text;
  async function tap(user, label) {
    const view = await screen(user);
    const hit = view.reply_markup.inline_keyboard.flat().find(button => button.text === label);
    assert.ok(hit?.callback_data, `Кнопка «${label}» отсутствует: ${view.text}`);
    await send(makeCallback(user, hit.callback_data, privateChat(user), view.message_id));
    return hit.callback_data;
  }
  const force = async (user, data) => send(makeCallback(user, data, privateChat(user), await screenId(user)));
  const count = table => db.prepare(`SELECT count(*) AS n FROM ${table}`).first('n');
  const app = id => db.prepare('SELECT * FROM applications WHERE id = ?').bind(id).first();
  const resetLimit = user => db.prepare('UPDATE users SET window_start = 0 WHERE id = ?').bind(user).run();
  async function waitFor(check) {
    for (let n = 0; n < 80; n++) {
      if (await check()) return;
      await sleep(20);
    }
    assert.fail('Очередь не достигла ожидаемого состояния');
  }
  async function fill(user, name, link) {
    await tap(user, 'Отправить игрока');
    await input(user, name);
    await input(user, link);
  }
  async function cron() {
    const result = await mf.dispatchFetch('https://rateplayer.example/test-cron');
    assert.equal(result.status, 200);
  }

  await t.test('Webhook проверяет секрет, настраивает Telegram и дедуплицирует обновления', async () => {
    const update = makeMessage(player, '/start');
    assert.equal((await post(update, 'wrong')).status, 403);
    assert.equal(await count('users'), 0);
    const setup = await mf.dispatchFetch('https://rateplayer.example/setup-webhook', {
      method: 'POST', headers: { [header]: secret },
    });
    assert.equal(setup.status, 200);
    assert.ok(calls.some(c => c.method === 'setWebhook' && c.url === 'https://rateplayer.example/webhook' && c.secret_token === secret));
    await send(update);
    const original = await screenId(player);
    await send(update);
    assert.equal(await screenId(player), original);
    assert.match(await content(player), /^Добро пожаловать в RatePlayer!/);
    await tap(player, 'О проекте');
    assert.equal(await screenId(player), original);
    await tap(player, 'Главное меню');
    await tap(player, 'Правила');
    assert.match(await content(player), /до трёх заявок/);
    await tap(player, 'Главное меню');
  });

  await t.test('Чужой ID не открывает /admin, не привязывает группу и не меняет заявку', async () => {
    await input(stranger, '/start');
    await input(stranger, '/admin');
    assert.match(await content(stranger), /доступна только администратору/);
    await input(stranger, '/setchat', groupChat);
    assert.equal(await count('settings'), 0);
    await force(stranger, 'a:block');
    assert.equal(await count('admin_flow'), 0);
    await input(admin, '/start');
    await input(admin, '/setchat', { ...groupChat, username: 'public_group' });
    assert.equal(await count('settings'), 0);
    await input(admin, '/setchat', groupChat);
    assert.equal(await db.prepare('SELECT value FROM settings').first('value'), String(group));
  });

  await t.test('Подписка, ошибки Telegram, черновик, подтверждение, восстановление доставки и дубликаты', async () => {
    await resetLimit(player);
    membership.set(player, 'left');
    await tap(player, 'Отправить игрока');
    assert.match(await content(player), /подпишитесь/);
    assert.equal(await count('drafts'), 0);
    membership.set(player, 'error');
    await tap(player, 'Проверить подписку');
    assert.match(await content(player), /не удалось проверить/);
    membership.set(player, 'member');
    await tap(player, 'Проверить подписку');
    await input(player, 'Ким');
    assert.match(await content(player), /имя и фамилию/);
    await input(player, 'Ким Санчес');
    await input(player, 'https://evil.example/playercareer');
    assert.match(await content(player), /Нужна прямая ссылка/);
    await input(player, 'https://t.me/PlayerCareer/');
    assert.match(await content(player), /https:\/\/t.me\/playercareer/);
    await tap(player, 'Изменить');
    await input(player, '/start');
    await tap(player, 'Отправить игрока');
    assert.match(await content(player), /Введите имя/);
    await input(player, 'Ким Санчес');
    await input(player, 'https://t.me/playercareer');
    membership.set(player, 'left');
    await tap(player, 'Подтвердить');
    assert.equal(await count('applications'), 0);
    assert.equal(await count('drafts'), 1);
    membership.set(player, 'member');
    await tap(player, 'Проверить подписку');
    failChatOnce = true;
    const confirm = (await screen(player)).reply_markup.inline_keyboard.flat().find(b => b.text === 'Подтвердить');
    const first = makeCallback(player, confirm.callback_data, privateChat(player), await screenId(player));
    const second = makeCallback(player, confirm.callback_data, privateChat(player), await screenId(player));
    const results = await Promise.all([post(first), post(second)]);
    assert.ok(results.every(r => [200, 503].includes(r.status)));
    await send(first);
    await send(second);
    assert.equal(await count('applications'), 1);
    assert.equal(await count('drafts'), 0);
    await waitFor(() => db.prepare("SELECT attempts FROM outbox WHERE kind = 'application'").first('attempts'));
    await db.prepare("UPDATE outbox SET ready_at = 0 WHERE kind = 'application'").run();
    await cron();
    const saved = await app(1);
    assert.ok(saved.admin_message_id);
    assert.match(messages.get(`${group}:${saved.admin_message_id}`).text, /НОВАЯ ЗАЯВКА[\s\S]*#0001[\s\S]*Telegram ID: 11001/);

    await resetLimit(player);
    await input(player, '/start');
    await fill(player, 'ким   санчес', 'http://telegram.me/PLAYERCAREER');
    await tap(player, 'Подтвердить');
    assert.match(await content(player), /уже есть \(#0001\)/);
    assert.equal(await count('applications'), 1);
    await tap(player, 'Отменить');
    assert.equal(await count('drafts'), 0);
  });

  await t.test('Оценка из группы, защита подтверждения, редактирование и история', async () => {
    const saved = await app(1);
    await send(makeCallback(stranger, 'a:rate:1', groupChat, saved.admin_message_id));
    assert.equal(await count('admin_flow'), 0);
    assert.ok(calls.some(c => c.method === 'answerCallbackQuery' && /Только администратор/.test(c.text)));
    await send(makeCallback(admin, 'a:rate:1', groupChat, saved.admin_message_id));
    assert.match(await content(admin), /Введите рейтинг/);
    await input(admin, '100');
    assert.match(await content(admin), /от 1 до 99/);
    await input(admin, '75');
    await input(admin, 'Точный пас.');
    const commit = await tap(admin, 'Подтвердить');
    await force(admin, commit);
    assert.equal((await app(1)).version, 1);
    await waitFor(() => calls.some(c => Number(c.chat_id) === player && /Рейтинг: 75/.test(c.text)));
    await waitFor(() => messages.get(`${group}:${saved.admin_message_id}`).text.includes('Оценено'));

    await input(admin, '/admin');
    await tap(admin, 'Изменение оценки');
    await tap(admin, '#0001 · Ким Санчес · Оценено');
    await tap(admin, 'Изменить оценку');
    await input(admin, '84');
    await input(admin, 'Оценка после пересмотра.');
    await tap(admin, 'Подтвердить');
    assert.equal((await app(1)).rating, 84);
    await waitFor(() => calls.some(c => c.method === 'sendMessage' && Number(c.chat_id) === player && /ОЦЕНКА ОБНОВЛЕНА/.test(c.text)));
    await input(player, '/start');
    await tap(player, 'Мои заявки');
    await tap(player, '#0001 · Ким Санчес');
    assert.match(await content(player), /Рейтинг: 84\nКомментарий: Оценка после пересмотра/);
    await force(stranger, 'p:1:0');
    assert.match(await content(stranger), /Заявка недоступна/);
  });

  await t.test('Отказ с причиной, поиск без учета регистра, блокировка и рассылка', async () => {
    await resetLimit(player);
    await input(player, '/start');
    await fill(player, 'Иван Петров', 'https://t.me/joinchat/AbCdEf0123');
    await tap(player, 'Подтвердить');
    assert.equal((await app(2)).career_url, 'https://t.me/+AbCdEf0123');
    await input(admin, '/admin');
    await tap(admin, 'Поиск игрока');
    await input(admin, 'ПЕТРОВ');
    await tap(admin, '#0002 · Иван Петров · Ожидает оценки');
    await tap(admin, 'Отклонить заявку');
    await input(admin, 'Укажите канал карьеры игрока.');
    await tap(admin, 'Подтвердить');
    assert.equal((await app(2)).status, 'rejected');
    await waitFor(() => calls.some(c => c.method === 'sendMessage' && Number(c.chat_id) === player && /Причина: Укажите канал/.test(c.text)));
    await input(admin, '/admin');
    await tap(admin, 'Блокировка');
    await input(admin, String(stranger));
    await force(stranger, 'submit');
    assert.ok(calls.some(c => c.method === 'answerCallbackQuery' && /Доступ к боту ограничен/.test(c.text)));
    await tap(admin, 'Админ-панель');
    await tap(admin, 'Рассылка сообщений');
    await input(admin, 'Новая неделя RP');
    const confirm = await tap(admin, 'Подтвердить');
    await force(admin, confirm);
    assert.equal(await count('broadcasts'), 1);
    await cron();
    assert.ok(calls.some(c => c.method === 'sendMessage' && Number(c.chat_id) === player && c.text === 'Новая неделя RP'));
    assert.ok(!calls.some(c => c.method === 'sendMessage' && Number(c.chat_id) === stranger && c.text === 'Новая неделя RP'));
    await tap(admin, 'Админ-панель');
    await tap(admin, 'Статистика пользователей');
    assert.match(await content(admin), /Заблокировано: 1[\s\S]*Оценено: 1[\s\S]*Отклонено: 1/);
    await tap(admin, 'Админ-панель');
    await tap(admin, 'Разблокировка');
    await input(admin, String(stranger));
    assert.equal(await db.prepare('SELECT blocked FROM users WHERE id = ?').bind(stranger).first('blocked'), 0);
  });

  await t.test('Лимит заявок и защита от частых действий', async () => {
    await resetLimit(player);
    await input(player, '/start');
    await fill(player, 'Анна Мартин', 'https://t.me/anothercareer');
    await tap(player, 'Подтвердить');
    await input(player, '/start');
    await fill(player, 'Пётр Иванов', 'https://t.me/fourthcareer');
    await tap(player, 'Подтвердить');
    assert.equal(await count('applications'), 3);
    for (const [label, expected] of [
      ['Все заявки', 3], ['Необработанные заявки', 1], ['Оценённые игроки', 1], ['Отклонённые заявки', 1],
    ]) {
      await input(admin, '/admin');
      await tap(admin, label);
      const cards = (await screen(admin)).reply_markup.inline_keyboard.flat()
        .filter(button => button.callback_data?.startsWith('a:view:'));
      assert.equal(cards.length, expected);
    }
    assert.match(await content(player), /три заявки в час/);
    for (let n = 0; n < 20; n++) await force(player, 'home');
    assert.ok(calls.some(c => c.method === 'answerCallbackQuery' && /Слишком часто/.test(c.text)));
  });
});
