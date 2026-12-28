export const ALLOWED_CHAT_ATTACHMENT_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const);

export const CHAT_ATTACHMENT_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
export const MAX_CHAT_ATTACHMENTS = 4;
export const MAX_CHAT_ATTACHMENT_BYTES = 5 * 1024 * 1024;

export function isSupportedChatAttachmentMimeType(mimeType: string | null | undefined): boolean {
  if (typeof mimeType !== "string") return false;
  return ALLOWED_CHAT_ATTACHMENT_MIMES.has(mimeType.trim().toLowerCase() as "image/png" | "image/jpeg" | "image/webp" | "image/gif");
}
