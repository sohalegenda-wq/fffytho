export interface Env {
  DB: D1Database;
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  ADMIN_ID: string;
  REQUIRED_CHANNEL: string;
  APPLICATION_CHAT_ID?: string;
}

export interface Actor {
  id: number;
  username?: string;
  is_bot?: boolean;
}

export interface Chat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  username?: string;
  invite_link?: string;
}

export interface Message {
  message_id: number;
  chat: Chat;
  from?: Actor;
  sender_chat?: Chat;
  text?: string;
}

export interface Callback {
  id: string;
  from: Actor;
  message?: Message;
  data?: string;
}

export interface Update {
  update_id: number;
  message?: Message;
  callback_query?: Callback;
}

export type Button = { text: string; callback_data: string } | { text: string; url: string };
export type Keyboard = Button[][];
export type Status = 'pending' | 'rated' | 'rejected';

export interface Application {
  id: number;
  user_id: number;
  username: string | null;
  player_name: string;
  career_url: string;
  chat_id: string;
  admin_message_id: number | null;
  created_at: number;
  status: Status;
  rating: number | null;
  note: string | null;
  version: number;
}

export interface User {
  id: number;
  blocked: number;
  menu_id: number | null;
  window_count: number;
}

export interface Draft {
  step: 'name' | 'link' | 'preview';
  name: string | null;
  career_url: string | null;
  nonce: string;
}

export interface AdminFlow {
  step: string;
  application_id: number | null;
  version: number | null;
  mode: 'rate' | 'edit' | 'reject' | null;
  rating: number | null;
  body: string | null;
  nonce: string;
}
