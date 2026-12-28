export type ChatAttachment = {
  id: string;
  dataUrl: string;
  mimeType: string;
  filename?: string;
};

export type ChatQueueItem = {
  id: string;
  text: string;
  createdAt: number;
  attachments?: ChatAttachment[];
  refreshSessions?: boolean;
  localCommandArgs?: string;
  localCommandName?: string;
  pendingRunId?: string;
  unconfirmedMessageId?: string;
};
