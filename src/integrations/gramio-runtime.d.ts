export type TelegramEntityType = "bold" | "italic" | "code" | "text_link" | "expandable_blockquote";

export type TelegramMessageEntity = Readonly<{
  type: TelegramEntityType;
  offset: number;
  length: number;
  url?: string;
}>;

export type TelegramInlineButton = Readonly<{
  text: string;
  callback_data: string;
}>;

export type TelegramInlineKeyboardMarkup = Readonly<{
  inline_keyboard: readonly (readonly TelegramInlineButton[])[];
}>;

export type TelegramLinkPreviewOptions = Readonly<{
  is_disabled: boolean;
}>;

export type TelegramReplyParameters = Readonly<{
  message_id: number;
}>;

export type TelegramSendMessageParams = Readonly<{
  chat_id: string | number;
  text: string;
  entities: readonly TelegramMessageEntity[];
  link_preview_options?: TelegramLinkPreviewOptions;
  disable_notification?: boolean;
  reply_parameters?: TelegramReplyParameters;
  reply_markup?: TelegramInlineKeyboardMarkup;
}>;

export type TelegramSendDocumentParams = Readonly<{
  chat_id: string | number;
  document: File;
  disable_notification?: boolean;
}>;

export type TelegramEditReplyMarkupParams = Readonly<{
  chat_id: string | number;
  message_id: number;
  reply_markup: TelegramInlineKeyboardMarkup;
}>;

export type CallbackMessageButton = Readonly<{
  text: string;
  callbackData: string | undefined;
}>;

export type CallbackMessage = Readonly<{
  id: number;
  replyMarkup:
    | Readonly<{
        inlineKeyboard: readonly (readonly CallbackMessageButton[])[];
      }>
    | undefined;
}>;

export type BookmarkCallback = Readonly<{
  chatId: number | undefined;
  data: string;
  message: CallbackMessage | undefined;
  answer: (parameters: Readonly<{ text: string; show_alert: boolean }>) => Promise<true>;
  editReplyMarkup: (replyMarkup: TelegramInlineKeyboardMarkup) => Promise<unknown>;
}>;

export declare const MediaUpload: Readonly<{
  path: (path: string, filename?: string) => Promise<File>;
  text: (text: string, filename?: string) => File;
}>;

export class Bot {
  constructor(token: string);
  on(event: "callback_query", handler: (context: BookmarkCallback) => Promise<void>): this;
  onStart(handler: () => void): this;
  onError(handler: (context: Readonly<{ error: unknown }>) => void): this;
  start(
    options: Readonly<{ allowedUpdates: readonly ["callback_query"]; dropPendingUpdates: false }>,
  ): Promise<unknown>;
  stop(): Promise<void>;

  readonly api: Readonly<{
    sendMessage(parameters: TelegramSendMessageParams): Promise<unknown>;
    sendDocument(parameters: TelegramSendDocumentParams): Promise<unknown>;
    editMessageReplyMarkup(parameters: TelegramEditReplyMarkupParams): Promise<unknown>;
  }>;
}
