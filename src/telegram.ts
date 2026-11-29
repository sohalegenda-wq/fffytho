import type { Env, Keyboard, Message } from './types';

export class TelegramError extends Error {
  constructor(readonly method: string, readonly code: number, description: string, readonly retryAfter = 0) {
    super(description);
  }
}

export class Telegram {
  constructor(private readonly token: Env['BOT_TOKEN']) {}

  async call<T>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
    try {
      const response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5_000),
        redirect: 'manual',
      });
      const result = await response.json<{
        ok: boolean;
        result: T;
        error_code?: number;
        description?: string;
        parameters?: { retry_after?: number };
      }>();
      if (!response.ok || !result.ok) {
        throw new TelegramError(method, result.error_code ?? response.status,
          result.description ?? 'Telegram API error', result.parameters?.retry_after);
      }
      return result.result;
    } catch (error) {
      if (error instanceof TelegramError) throw error;
      throw new TelegramError(method, 503, 'Telegram API unavailable');
    }
  }

  send(chat: string | number, text: string, keyboard: Keyboard = []) {
    return this.call<Message>('sendMessage', {
      chat_id: chat,
      text,
      reply_markup: { inline_keyboard: keyboard },
      link_preview_options: { is_disabled: true },
    });
  }

  edit(chat: string | number, message: number, text: string, keyboard: Keyboard = []) {
    return this.call<Message | true>('editMessageText', {
      chat_id: chat,
      message_id: message,
      text,
      reply_markup: { inline_keyboard: keyboard },
      link_preview_options: { is_disabled: true },
    });
  }

  async answer(id: string, text?: string, alert = false) {
    try {
      await this.call('answerCallbackQuery', { callback_query_id: id, text, show_alert: alert });
    } catch (error) {
      logError(error);
    }
  }
}

export function unchanged(error: unknown) {
  return error instanceof TelegramError && /message is not modified/i.test(error.message);
}

export function logError(error: unknown) {
  if (error instanceof TelegramError) {
    console.warn('Telegram API', error.method, error.code);
  } else {
    console.error('RatePlayer operation failed', error instanceof Error ? error.name : 'UnknownError');
  }
}
