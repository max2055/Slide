import "./hertzbeat-jump.css";
import { authFetch } from "../../api/index.js";
import { fetchHertzBeatCapabilities, safeHttpOrigin, type HertzBeatCapabilitiesState } from "./components/hertzbeat-resource-helpers.js";
import { normalizeJumpBasePath, parseHertzBeatJumpTarget, parseHertzBeatMonitorId } from "./hertzbeat-jump-path.js";

export interface HertzBeatJumpDeps {
  fetchFn?: typeof authFetch;
  fetchCapabilities?: () => Promise<HertzBeatCapabilitiesState>;
  navigate?: (url: string) => void;
  reload?: () => void;
  basePath?: string;
}

const SSO_REQUEST_TIMEOUT_MS = 10_000;
const ALLOWED_KEYS = new Set(["monitorId", "target", "expectedOrigin"]);

function ensureNoReferrerMeta(doc: Document): void {
  const existing = doc.head.querySelector('meta[name="referrer"]');
  if (existing) { existing.setAttribute("content", "no-referrer"); return; }
  const meta = doc.createElement("meta");
  meta.setAttribute("name", "referrer");
  meta.setAttribute("content", "no-referrer");
  doc.head.appendChild(meta);
}

function createJumpView(doc: Document, homePath: string, onReload: () => void) {
  const shell = doc.createElement("main");
  shell.className = "hb-jump-shell";
  const card = doc.createElement("section");
  card.className = "hb-jump-card";
  card.setAttribute("aria-live", "polite");
  const titleEl = doc.createElement("h1");
  titleEl.className = "hb-jump-title";
  titleEl.textContent = "正在跳转至 HertzBeat…";
  const detailEl = doc.createElement("p");
  detailEl.className = "hb-jump-detail";
  detailEl.textContent = "正在验证会话并打开 HertzBeat 监控页面，请稍候。";
  card.append(titleEl, detailEl);
  shell.appendChild(card);
  doc.body.replaceChildren(shell);

  return {
    showError: (title: string, detail: string, allowRetry = false) => {
      doc.title = `${title} - Slide`;
      card.setAttribute("role", "alert");
      titleEl.textContent = title;
      detailEl.textContent = detail;
      const actions = doc.createElement("div");
      actions.className = "hb-jump-actions";
      if (allowRetry) {
        const retryBtn = doc.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "btn-primary btn-sm";
        retryBtn.textContent = "重试";
        retryBtn.addEventListener("click", onReload);
        actions.appendChild(retryBtn);
      }
      const backLink = doc.createElement("a");
      backLink.className = allowRetry ? "btn btn-sm" : "btn-primary btn-sm";
      backLink.setAttribute("href", homePath);
      backLink.textContent = "返回 Slide";
      actions.appendChild(backLink);
      card.replaceChildren(titleEl, detailEl, actions);
    },
  };
}

function buildSsoBridgeUrl(origin: string, nextPath: string, data: { token: string; refreshToken?: unknown; user?: unknown }): string {
  const hash = new URLSearchParams({ t: data.token });
  if (typeof data.refreshToken === "string" && data.refreshToken) hash.set("r", data.refreshToken);
  if (data.user && typeof data.user === "object" && !Array.isArray(data.user)) hash.set("u", JSON.stringify(data.user));
  return `${origin}/slide-sso.html?next=${encodeURIComponent(nextPath)}#${hash.toString()}`;
}

export async function runHertzBeatJump(win: Window, deps: HertzBeatJumpDeps = {}): Promise<void> {
  const doc = win.document;
  const base = normalizeJumpBasePath(deps.basePath ?? (win as { __SLIDE_CONTROL_UI_BASE_PATH__?: string }).__SLIDE_CONTROL_UI_BASE_PATH__);
  const fetchFn = deps.fetchFn ?? authFetch;
  const fetchCaps = deps.fetchCapabilities ?? (() => fetchHertzBeatCapabilities());
  const navigate = deps.navigate ?? ((url: string) => win.location.replace(url));
  const reload = deps.reload ?? (() => win.location.reload());

  ensureNoReferrerMeta(doc);
  doc.title = "正在跳转至 HertzBeat…";
  const { showError } = createJumpView(doc, base ? `${base}/` : "/", reload);

  const params = new URLSearchParams(win.location.search);
  const seen = new Set<string>();
  let hasInvalidQueryKey = false;
  for (const [key] of params.entries()) {
    if (!ALLOWED_KEYS.has(key) || seen.has(key)) { hasInvalidQueryKey = true; break; }
    seen.add(key);
  }
  const rawMonitorId = params.get("monitorId"), rawTarget = params.get("target"), rawExpected = params.get("expectedOrigin");
  const monitorId = parseHertzBeatMonitorId(rawMonitorId), target = parseHertzBeatJumpTarget(rawTarget);
  const expectedOrigin = rawExpected === null ? null : safeHttpOrigin(rawExpected);
  const nextPath = !hasInvalidQueryKey && !(rawMonitorId !== null && rawTarget !== null)
    ? (monitorId ? `/monitors/${monitorId}` : target === "monitors" ? "/monitors" : null)
    : null;
  if (!nextPath || (rawExpected !== null && !expectedOrigin)) {
    showError("监控跳转参数无效", "请返回 Slide 页面重新点击打开。");
    return;
  }
  const mismatch = () => showError("HertzBeat 访问地址已变更", "当前链接对应的 HertzBeat 地址与服务端最新配置不一致，请返回 Slide 刷新页面后重试。");

  try {
    const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(SSO_REQUEST_TIMEOUT_MS) : undefined;
    const res = await fetchFn("/api/monitoring/hertzbeat/sso-session", { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal });
    if (res.status === 401) { showError("请先登录 Slide", "当前会话未登录或已过期，请返回 Slide 登录后重试。"); return; }
    if (res.status === 403) { showError("无权访问 HertzBeat 监控", "当前账号缺少查看监控或跳转权限。"); return; }
    const body = await res.json().catch(() => null) as { error?: unknown; token?: unknown; refreshToken?: unknown; user?: unknown; uiOrigin?: unknown } | null;

    if (res.ok) {
      const mintedOrigin = safeHttpOrigin(body?.uiOrigin);
      if (mintedOrigin) {
        if (expectedOrigin && mintedOrigin !== expectedOrigin) { mismatch(); return; }
        navigate(body && typeof body.token === "string" && body.token
          ? buildSsoBridgeUrl(mintedOrigin, nextPath, { token: body.token, refreshToken: body.refreshToken, user: body.user })
          : `${mintedOrigin}${nextPath}`);
        return;
      }
    }
    if (res.status === 409 && body?.error === "HERTZBEAT_NOT_ENABLED") { showError("HertzBeat 集成未启用", "请先在 Slide 系统设置中启用并配置 HertzBeat。"); return; }
    if (res.status === 503 && body?.error === "SESSION_REFRESH_UNCONFIRMED") { showError("会话状态待确认", "登录刷新结果未确认，请返回 Slide 重新认证后再试。"); return; }

    const fallbackOrigin = safeHttpOrigin((await fetchCaps()).uiOrigin);
    if (fallbackOrigin) {
      if (expectedOrigin && fallbackOrigin !== expectedOrigin) { mismatch(); return; }
      navigate(`${fallbackOrigin}${nextPath}`);
      return;
    }
    showError("无法跳转到 HertzBeat", "未能获取 HertzBeat 访问地址，请稍后重试或返回 Slide 检查集成配置。", true);
  } catch {
    showError("无法跳转到 HertzBeat", "请求 Slide 后端失败，请检查网络连接后重试。", true);
  }
}
