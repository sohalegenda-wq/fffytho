import { Telegram, TelegramError, unchanged } from './telegram';
import type { Actor, Callback, Env, Keyboard, User } from './types';

export const ADMIN_ID = 8481252448;

export class BotContext {
  readonly telegram: Telegram;
  queued = false;

  constructor(
    readonly env: Env,
    readonly actor: Actor,
    readonly user: User | null,
    readonly callback?: Callback,
  ) {
    this.telegram = new Telegram(env.BOT_TOKEN);
  }

  get db() {
    return this.env.DB;
  }

  get admin() {
    return this.actor.id === ADMIN_ID && this.env.ADMIN_ID === String(ADMIN_ID);
  }

  get id() {
    return this.actor.id;
  }

  async screen(text: string, keyboard: Keyboard, fresh = false, privateOnly = false) {
    const source = this.callback?.message;
    const messageId = source?.chat.type === 'private' ? source.message_id : this.user?.menu_id;
    if (!fresh && !privateOnly && messageId) {
      try {
        await this.telegram.edit(this.id, messageId, text, keyboard);
      } catch (error) {
        if (!unchanged(error)) {
          if (!(error instanceof TelegramError) || error.code !== 400 ||
              !/message to edit not found|message can't be edited|there is no text in the message/i.test(error.message)) {
            throw error;
          }
          await this.sendScreen(text, keyboard);
          return;
        }
      }
      if (this.user?.menu_id !== messageId) await this.saveMenu(messageId);
    } else {
      await this.sendScreen(text, keyboard);
    }
  }

  async answer(text?: string, alert = false) {
    if (this.callback) await this.telegram.answer(this.callback.id, text, alert);
  }

  async applicationChat() {
    const saved = await this.db.prepare("SELECT value FROM settings WHERE key = 'application_chat'")
      .first<string>('value');
    return saved || this.env.APPLICATION_CHAT_ID || '';
  }

  clearAdminFlow() {
    return this.db.prepare('DELETE FROM admin_flow WHERE user_id = ?').bind(this.id).run();
  }

  private async sendScreen(text: string, keyboard: Keyboard) {
    const message = await this.telegram.send(this.id, text, keyboard);
    await this.saveMenu(message.message_id);
  }

  private async saveMenu(id: number) {
    await this.db.prepare('UPDATE users SET menu_id = ? WHERE id = ?').bind(id, this.id).run();
  }
}
