import { RuntimeError, type StreamingLimits } from '@slide/agent-core';
import type { ChatEvent, ChatEventConsumer } from './types.js';

export async function consumeChatEvent(consumer: ChatEventConsumer, event: ChatEvent, timeoutMs: number, parent?: AbortSignal): Promise<void> {
  const controller = new AbortController();
  const cancel = () => controller.abort(parent?.reason);
  const timer = setTimeout(() => controller.abort(new RuntimeError('STREAM_CONSUMER_TIMEOUT', 'Chat consumer timed out')), timeoutMs);
  let rejectAbort!: () => void;
  const boundary = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(controller.signal.reason);
    controller.signal.addEventListener('abort', rejectAbort, { once: true });
  });
  void boundary.catch(() => {});
  parent?.addEventListener('abort', cancel, { once: true });
  if (parent?.aborted) cancel();
  try {
    controller.signal.throwIfAborted();
    const request = consumer(event, controller.signal);
    if (request) await Promise.race([request, boundary]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', cancel);
    controller.signal.removeEventListener('abort', rejectAbort);
  }
}

function estimateEventBytes(event: ChatEvent): number {
  if (event.type === 'text_delta' && !event.reset && event.projection) {
    return Buffer.byteLength(JSON.stringify(event.projection), 'utf8') + 128;
  }
  return Buffer.byteLength(JSON.stringify(event), 'utf8');
}

export function orderedChatConsumer(consumer: ChatEventConsumer, limits: StreamingLimits = {}): ChatEventConsumer {
  let tail = Promise.resolve(), pendingEvents = 0, pendingBytes = 0;
  const maxEvents = limits.maxPendingEvents ?? 64, maxBytes = limits.maxPendingBytes ?? 1024 * 1024, timeout = limits.consumerTimeoutMs ?? 30_000;
  return (event, signal) => {
    const bytes = estimateEventBytes(event);
    if (bytes > maxBytes || pendingBytes + bytes > maxBytes || pendingEvents >= maxEvents) {
      return Promise.reject(new RuntimeError('STREAM_CONSUMER_OVERFLOW', 'Chat consumer capacity exceeded'));
    }
    pendingEvents++; pendingBytes += bytes;
    const delivery = tail.then(() => consumeChatEvent(consumer, event, timeout, signal)).finally(() => { pendingEvents--; pendingBytes -= bytes; });
    tail = delivery.catch(() => {});
    return delivery;
  };
}
