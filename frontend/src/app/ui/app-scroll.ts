/** Distance (px) from the bottom within which we consider the user "near bottom". */
const NEAR_BOTTOM_THRESHOLD = 80;
const readingPositions = new WeakMap<HTMLElement, number>();
const scrollScheduleSeq = new WeakMap<object, number>();

function syncTailFollowingAttr(target: HTMLElement | null, following: boolean): void {
  if (!target) return;
  if (following) target.setAttribute("data-chat-following-tail", "");
  else target.removeAttribute("data-chat-following-tail");
}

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

function queryHost(host: Partial<ScrollHost>, selectors: string): Element | null {
  return typeof host.querySelector === "function" ? host.querySelector(selectors) : null;
}

export function scheduleChatScroll(host: ScrollHost, force = false, smooth = false) {
  const requestSeq = (scrollScheduleSeq.get(host) ?? 0) + 1;
  scrollScheduleSeq.set(host, requestSeq);
  if (host.chatScrollFrame) {
    cancelAnimationFrame(host.chatScrollFrame);
    host.chatScrollFrame = null;
  }
  if (host.chatScrollTimeout != null) {
    clearTimeout(host.chatScrollTimeout);
    host.chatScrollTimeout = null;
  }
  const pickScrollTarget = () => {
    const container = queryHost(host, ".chat-thread") as HTMLElement | null;
    if (container) {
      const overflowY = getComputedStyle(container).overflowY;
      const canScroll =
        overflowY === "auto" ||
        overflowY === "scroll" ||
        container.scrollHeight - container.clientHeight > 1;
      if (canScroll) {
        return container;
      }
    }
    return (document.scrollingElement ?? document.documentElement) as HTMLElement | null;
  };
  // Wait for Lit render to complete, then scroll
  void host.updateComplete.then(() => {
    if (scrollScheduleSeq.get(host) !== requestSeq) {
      return;
    }
    host.chatScrollFrame = requestAnimationFrame(() => {
      if (scrollScheduleSeq.get(host) !== requestSeq) {
        return;
      }
      host.chatScrollFrame = null;
      const target = pickScrollTarget();
      if (!target) {
        return;
      }
      if (target.dataset.historyReading === "true") {
        syncTailFollowingAttr(target, false);
        host.chatNewMessagesBelow = true;
        return;
      }

      // force=true only overrides when we haven't auto-scrolled yet (initial load).
      // After initial load, respect the user's scroll position.
      const effectiveForce = force && !host.chatHasAutoScrolled;
      const shouldStick =
        effectiveForce || host.chatUserNearBottom;

      if (!shouldStick) {
        // User is scrolled up — flag that new content arrived below.
        syncTailFollowingAttr(target, false);
        host.chatNewMessagesBelow = true;
        return;
      }
      if (effectiveForce) {
        host.chatHasAutoScrolled = true;
      }
      syncTailFollowingAttr(target, true);
      const smoothEnabled =
        smooth &&
        (typeof window === "undefined" ||
          typeof window.matchMedia !== "function" ||
          !window.matchMedia("(prefers-reduced-motion: reduce)").matches);
      const scrollTop = target.scrollHeight;
      if (typeof target.scrollTo === "function") {
        target.scrollTo({ top: scrollTop, behavior: smoothEnabled ? "smooth" : "auto" });
      } else {
        target.scrollTop = scrollTop;
      }
      host.chatUserNearBottom = true;
      host.chatNewMessagesBelow = false;
      const retryDelay = effectiveForce ? 150 : 120;
      host.chatScrollTimeout = window.setTimeout(() => {
        host.chatScrollTimeout = null;
        if (scrollScheduleSeq.get(host) !== requestSeq) {
          return;
        }
        const latest = pickScrollTarget();
        if (!latest || latest.dataset.historyReading === "true") {
          return;
        }
        const shouldStickRetry =
          effectiveForce ||
          host.chatUserNearBottom;
        if (!shouldStickRetry) {
          return;
        }
        latest.scrollTop = latest.scrollHeight;
        host.chatUserNearBottom = true;
      }, retryDelay);
    });
  });
}

export function scheduleLogsScroll(host: ScrollHost, force = false) {
  if (host.logsScrollFrame) {
    cancelAnimationFrame(host.logsScrollFrame);
  }
  void host.updateComplete.then(() => {
    host.logsScrollFrame = requestAnimationFrame(() => {
      host.logsScrollFrame = null;
      const container = queryHost(host, ".log-stream") as HTMLElement | null;
      if (!container) {
        return;
      }
      const distanceFromBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight;
      const shouldStick = force || distanceFromBottom < 80;
      if (!shouldStick) {
        return;
      }
      container.scrollTop = container.scrollHeight;
    });
  });
}

export function handleChatScroll(host: ScrollHost, event: Event) {
  const container = event.currentTarget as HTMLElement | null;
  if (!container) {
    return;
  }
  const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
  const previous = readingPositions.get(container);
  const upward = previous !== undefined && container.scrollTop < previous - 1;
  readingPositions.set(container, container.scrollTop);

  // If the user explicitly scrolled back down to the actual latest end of the thread
  // (not the programmatic history jump itself), exit history-reading mode automatically
  // so the "回到最新" button disappears without requiring an extra click.
  const atHistoryTailBottom = !upward && distanceFromBottom <= 24;
  const jumpTopRaw = container.dataset.historyJumpTop;
  const isProgrammaticJumpScroll =
    container.dataset.historyJumping === "true" &&
    (jumpTopRaw === undefined || Math.abs(container.scrollTop - Number(jumpTopRaw)) <= 4);
  let exitedHistoryReading = false;
  if (
    container.dataset.historyReading === "true" &&
    !isProgrammaticJumpScroll &&
    container.dataset.historyAtTail === "true" &&
    atHistoryTailBottom
  ) {
    exitedHistoryReading = true;
    delete container.dataset.historyReading;
    delete container.dataset.historyJumping;
    delete container.dataset.historyJumpTop;
    // Clear history-reading state without changing windowRange.start mid-scroll
    // (which would prepend older turns above scrollTop and displace the viewport).
    container.dispatchEvent(new Event("chat-history-reached-tail"));
  }

  host.chatUserNearBottom =
    distanceFromBottom <= 4 ||
    exitedHistoryReading ||
    (!upward && host.chatUserNearBottom && distanceFromBottom < NEAR_BOTTOM_THRESHOLD);
  host.chatNewMessagesBelow = !host.chatUserNearBottom;
  // Explicit history navigation remains pinned until the user returns to the tail.
  if (container.dataset.historyReading === "true") host.chatUserNearBottom = false;
  // Clear the "new messages below" indicator when user scrolls back to bottom.
  if (host.chatUserNearBottom) {
    host.chatNewMessagesBelow = false;
  }
  syncTailFollowingAttr(container, host.chatUserNearBottom);
}

export function handleLogsScroll(host: ScrollHost, event: Event) {
  const container = event.currentTarget as HTMLElement | null;
  if (!container) {
    return;
  }
  const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
  host.logsAtBottom = distanceFromBottom < 80;
}

export function resetChatScroll(host: ScrollHost) {
  const thread = queryHost(host, ".chat-thread") as HTMLElement | null;
  if (thread) {
    delete thread.dataset.historyReading;
    thread.dispatchEvent(new Event("chat-history-reset"));
  }
  host.chatHasAutoScrolled = false;
  host.chatUserNearBottom = true;
  host.chatNewMessagesBelow = false;
}

export function exportLogs(lines: string[], label: string) {
  if (lines.length === 0) {
    return;
  }
  const blob = new Blob([`${lines.join("\n")}\n`], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  anchor.href = url;
  anchor.download = `slide-logs-${label}-${stamp}.log`;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function observeTopbar(host: ScrollHost) {
  if (typeof ResizeObserver === "undefined") {
    return;
  }
  const topbar = queryHost(host, ".topbar");
  if (!topbar) {
    return;
  }
  const update = () => {
    const { height } = topbar.getBoundingClientRect();
    host.style.setProperty("--topbar-height", `${height}px`);
  };
  update();
  host.topbarObserver = new ResizeObserver(() => update());
  host.topbarObserver.observe(topbar);
}
