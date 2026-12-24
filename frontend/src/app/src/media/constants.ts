export type MediaKind = "image" | "audio" | "video" | "document";

export function mediaKindFromMime(mime?: string | null): MediaKind | undefined {
  if (!mime) return undefined;
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("text/") || mime.startsWith("application/")) return "document";
  return undefined;
}
