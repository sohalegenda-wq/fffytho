import type { Application, Draft, Keyboard, Status } from './types';

export const labels: Record<Status, string> = {
  pending: 'Ожидает оценки',
  rated: 'Оценено',
  rejected: 'Отклонено',
};

export const button = (text: string, callback_data: string) => ({ text, callback_data });
export const menuButton = [button('Главное меню', 'home')];
export const adminButton = [button('Админ-панель', 'admin')];

export const welcome = 'Добро пожаловать в RatePlayer!\n\nЗдесь вы можете отправить своего футболиста на профессиональную оценку.';
export const mainMenu: Keyboard = [
  [button('Отправить игрока', 'submit')],
  [button('Мои заявки', 'mine:0')],
  [button('Правила', 'rules'), button('О проекте', 'about')],
];

export const adminMenu: Keyboard = [
  [button('Все заявки', 'a:list:all:0'), button('Необработанные заявки', 'a:list:pending:0')],
  [button('Оценённые игроки', 'a:list:rated:0'), button('Отклонённые заявки', 'a:list:rejected:0')],
  [button('Поиск игрока', 'a:search'), button('Изменение оценки', 'a:editlist:0')],
  [button('Статистика пользователей', 'a:stats'), button('Рассылка сообщений', 'a:broadcast')],
  [button('Блокировка', 'a:block'), button('Разблокировка', 'a:unblock')],
  [button('Закрытый чат заявок', 'a:chat')],
  menuButton,
];

export const subscription = (channel: string, draft?: Draft | null): Keyboard => [
  [{ text: 'Подписаться на канал', url: `https://t.me/${channel.slice(1)}` }],
  [button('Проверить подписку', 'submit')],
  ...(draft ? [[button('Отменить', `d:cancel:${draft.nonce}`)]] : []),
  menuButton,
];

export function draftView(draft: Draft): [string, Keyboard] {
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

export function resultLines(application: Application): string[] {
  if (application.status === 'rated') {
    return [`Рейтинг: ${application.rating}`, `Комментарий: ${application.note}`];
  }
  if (application.status === 'rejected') return [`Причина: ${application.note}`];
  return [];
}

const dateFormat = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Asia/Almaty',
  dateStyle: 'short',
  timeStyle: 'short',
});

export const number = (id: number) => '#' + String(id).padStart(4, '0');

export function applicationView(application: Application, admin: boolean): string {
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

export function reviewButtons(application: Application): Keyboard {
  if (application.status === 'pending') {
    return [[button('Оценить игрока', `a:rate:${application.id}`), button('Отклонить заявку', `a:reject:${application.id}`)]];
  }
  if (application.status === 'rated') return [[button('Изменить оценку', `a:edit:${application.id}`)]];
  return [];
}

export function playerName(input: string) {
  const value = input.normalize('NFKC').trim().replace(/[^\S\r\n]+/gu, ' ');
  if (value.length > 90 || !/^[\p{L}\p{M}][\p{L}\p{M}.'’\-]*(?: [\p{L}\p{M}][\p{L}\p{M}.'’\-]*)+$/u.test(value)) {
    return null;
  }
  return value;
}

export function nameKey(name: string) {
  return name.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

export function careerLink(input: string): string | null {
  const match = /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([a-z][a-z0-9_]{3,31}|\+[a-z0-9_-]{8,128}|joinchat\/[a-z0-9_-]{8,128})\/?$/i.exec(input.trim());
  if (!match) return null;
  const path = match[1];
  if (/^joinchat\//i.test(path)) return 'https://t.me/+' + path.split('/')[1];
  if (path.startsWith('+')) return 'https://t.me/' + path;
  if (/^(share|proxy|socks|iv|addstickers|addemoji|setlanguage|login|confirmphone|invoice|boost|giftcode|addlist|contact|m|nft|bg)$/i.test(path)) return null;
  return 'https://t.me/' + path.toLowerCase();
}
