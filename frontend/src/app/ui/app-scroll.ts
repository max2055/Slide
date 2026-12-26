const NEAR_BOTTOM_THRESHOLD = 80;
const readingPositions = new WeakMap<HTMLElement, number>();
const scrollScheduleSeq = new WeakMap<object, number>();

type ScrollHost = {
  updateComplete: Promise<unknown>;
  querySelector: (selectors: string) => Element | null;
  style: CSSStyleDeclaration;
  chatScrollFrame: number | null;
  chatScrollTimeout: number | null;
  chatHasAutoScrolled: boolean;
  chatUserNearBottom: boolean;
  chatNewMessagesBelow: boolean;
  logsScrollFrame: number | null;
  logsAtBottom: boolean;
  topbarObserver: ResizeObserver | null;
};

const syncTailFollowingAttr = (target: HTMLElement | null, following: boolean) => {
  if (!target) return;
  if (following) target.setAttribute("data-chat-following-tail", "");
  else target.removeAttribute("data-chat-following-tail");
};
const queryHost = (host: Partial<ScrollHost>, sel: string) => (typeof host.querySelector === "function" ? host.querySelector(sel) : null);

export function scheduleChatScroll(host: ScrollHost, force = false, smooth = false) {
  const requestSeq = (scrollScheduleSeq.get(host) ?? 0) + 1;
  scrollScheduleSeq.set(host, requestSeq);
  if (host.chatScrollFrame) { cancelAnimationFrame(host.chatScrollFrame); host.chatScrollFrame = null; }
  if (host.chatScrollTimeout != null) { clearTimeout(host.chatScrollTimeout); host.chatScrollTimeout = null; }
  const pickScrollTarget = () => {
    const container = queryHost(host, ".chat-thread") as HTMLElement | null;
    if (container) {
      const overflowY = getComputedStyle(container).overflowY;
      if (overflowY === "auto" || overflowY === "scroll" || container.scrollHeight - container.clientHeight > 1) return container;
    }
    return (document.scrollingElement ?? document.documentElement) as HTMLElement | null;
  };
  void host.updateComplete.then(() => {
    if (scrollScheduleSeq.get(host) !== requestSeq) return;
    host.chatScrollFrame = requestAnimationFrame(() => {
      if (scrollScheduleSeq.get(host) !== requestSeq) return;
      host.chatScrollFrame = null;
      const target = pickScrollTarget();
      if (!target) return;
      const effectiveForce = force && !host.chatHasAutoScrolled;
      if (target.dataset.historyReading === "true" || !(effectiveForce || host.chatUserNearBottom)) {
        syncTailFollowingAttr(target, false);
        host.chatNewMessagesBelow = true;
        return;
      }
      if (effectiveForce) host.chatHasAutoScrolled = true;
      syncTailFollowingAttr(target, true);
      const smoothEnabled = smooth && (typeof window === "undefined" || typeof window.matchMedia !== "function" || !window.matchMedia("(prefers-reduced-motion: reduce)").matches);
      if (typeof target.scrollTo === "function") target.scrollTo({ top: target.scrollHeight, behavior: smoothEnabled ? "smooth" : "auto" });
      else target.scrollTop = target.scrollHeight;
      host.chatUserNearBottom = true;
      host.chatNewMessagesBelow = false;
      host.chatScrollTimeout = window.setTimeout(() => {
        host.chatScrollTimeout = null;
        if (scrollScheduleSeq.get(host) !== requestSeq) return;
        const latest = pickScrollTarget();
        if (!latest || latest.dataset.historyReading === "true" || !(effectiveForce || host.chatUserNearBottom)) return;
        latest.scrollTop = latest.scrollHeight;
        host.chatUserNearBottom = true;
      }, effectiveForce ? 150 : 120);
    });
  });
}

export function scheduleLogsScroll(host: ScrollHost, force = false) {
  if (host.logsScrollFrame) cancelAnimationFrame(host.logsScrollFrame);
  void host.updateComplete.then(() => {
    host.logsScrollFrame = requestAnimationFrame(() => {
      host.logsScrollFrame = null;
      const container = queryHost(host, ".log-stream") as HTMLElement | null;
      if (!container) return;
      if (force || container.scrollHeight - container.scrollTop - container.clientHeight < NEAR_BOTTOM_THRESHOLD) {
        container.scrollTop = container.scrollHeight;
      }
    });
  });
}

export function handleChatScroll(host: ScrollHost, event: Event) {
  const container = event.currentTarget as HTMLElement | null;
  if (!container) return;
  const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
  const previous = readingPositions.get(container);
  const upward = previous !== undefined && container.scrollTop < previous - 1;
  readingPositions.set(container, container.scrollTop);
  const jumpTopRaw = container.dataset.historyJumpTop;
  const isProgrammaticJumpScroll = container.dataset.historyJumping === "true" && (jumpTopRaw === undefined || Math.abs(container.scrollTop - Number(jumpTopRaw)) <= 4);
  let exitedHistoryReading = false;
  if (container.dataset.historyReading === "true" && !isProgrammaticJumpScroll && container.dataset.historyAtTail === "true" && !upward && distanceFromBottom <= 24) {
    exitedHistoryReading = true;
    delete container.dataset.historyReading;
    delete container.dataset.historyJumping;
    delete container.dataset.historyJumpTop;
    container.dispatchEvent(new Event("chat-history-reached-tail"));
  }
  host.chatUserNearBottom = distanceFromBottom <= 4 || exitedHistoryReading || (!upward && host.chatUserNearBottom && distanceFromBottom < NEAR_BOTTOM_THRESHOLD);
  host.chatNewMessagesBelow = !host.chatUserNearBottom;
  if (container.dataset.historyReading === "true") host.chatUserNearBottom = false;
  if (host.chatUserNearBottom) host.chatNewMessagesBelow = false;
  syncTailFollowingAttr(container, host.chatUserNearBottom);
}

export function handleLogsScroll(host: ScrollHost, event: Event) {
  const container = event.currentTarget as HTMLElement | null;
  if (container) host.logsAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < NEAR_BOTTOM_THRESHOLD;
}

export function resetChatScroll(host: ScrollHost) {
  const thread = queryHost(host, ".chat-thread") as HTMLElement | null;
  if (thread) { delete thread.dataset.historyReading; thread.dispatchEvent(new Event("chat-history-reset")); }
  host.chatHasAutoScrolled = false;
  host.chatUserNearBottom = true;
  host.chatNewMessagesBelow = false;
}

export function exportLogs(lines: string[], label: string) {
  if (lines.length === 0) return;
  const url = URL.createObjectURL(new Blob([`${lines.join("\n")}\n`], { type: "text/plain" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `slide-logs-${label}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.log`;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function observeTopbar(host: ScrollHost) {
  const topbar = typeof ResizeObserver !== "undefined" ? queryHost(host, ".topbar") : null;
  if (!topbar) return;
  const update = () => host.style.setProperty("--topbar-height", `${topbar.getBoundingClientRect().height}px`);
  update();
  host.topbarObserver = new ResizeObserver(update);
  host.topbarObserver.observe(topbar);
}
