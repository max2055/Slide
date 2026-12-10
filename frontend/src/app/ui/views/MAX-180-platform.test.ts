import { afterEach, expect, it, vi } from "vitest";
const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock("../../../api/index.js", () => ({ authFetch }));
import "./platform-observations.js";
const snapshot = {
  schemaVersion: 1,
  generatedAt: "2026-10-15T10:00:00Z",
  releaseId: "release-MAX180",
  commitSha: "a".repeat(40),
  uptimeSeconds: 42,
  components: [
    {
      component: "api",
      quality: "good",
      gaps: [],
      groups: [{ count: 3, failures: 0, lastObservedAt: "2026-10-15T09:59:00Z" }],
    },
  ],
  logs: {
    quality: "degraded",
    groups: [{ component: 'api', eventType: 'request.completed', count: 3, failures: 0, lastObservedAt: '2026-10-15T09:59:00Z' }],
    gaps: ["LOG_WINDOW_PRECEDES_PROCESS"],
    persistence: "process-local",
  },
};
const ok = (data: unknown = snapshot) => ({ ok: true, json: async () => data });
async function settle(view: any) {
  await new Promise((r) => setTimeout(r, 0));
  await view.updateComplete;
}
async function mount() {
  const view = document.createElement("platform-observations-page") as any;
  document.body.append(view);
  await settle(view);
  return view;
}
afterEach(() => {
  document.body.replaceChildren();
  authFetch.mockReset();
});
it("renders only actual log groups and preserves known release evidence", async () => {
  authFetch.mockResolvedValue(ok());
  const view = await mount();
  const root = view.shadowRoot;
  expect(root.querySelectorAll("tbody tr")).toHaveLength(1);
  expect(root.textContent).toContain("查询范围早于本进程启动");
  expect(root.querySelector("details.version").open).toBe(false);
  expect(root.querySelector("details.version").textContent).toContain("release-MAX180");
  expect(authFetch).toHaveBeenCalledTimes(1);
});
it.each([
  [{ schemaVersion: 1 }, "日志暂不可读"],
  [{ ...snapshot, logs: { groups: [], gaps: ["LOG_EVIDENCE_MISSING"] } }, "当前范围没有日志记录"],
])("does not fill an unknown or empty window with default values", async (response, text) => {
  authFetch.mockResolvedValue(ok(response));
  const view = await mount();
  expect(view.shadowRoot.querySelector("app-empty-state").getAttribute("title")).toBe(text);
  expect(view.shadowRoot.querySelector("tbody")).toBeNull();
});
it("refresh failure clears a prior healthy-looking snapshot and open details", async () => {
  authFetch.mockResolvedValueOnce(ok()).mockResolvedValueOnce({ ok: false, status: 503 });
  const view = await mount();
  view.shadowRoot.querySelector("button").click();
  await settle(view);
  expect(view.shadowRoot.textContent).toContain("HTTP 503");
  expect(view.shadowRoot.querySelector("tbody")).toBeNull();
  expect(view.shadowRoot.querySelector("app-dialog")).toBeNull();
});
it.each(["slide-permissions-loaded", "slide-session-expired"])(
  "clears evidence and ignores in-flight responses on %s",
  async (event) => {
    let resolve!: (v: unknown) => void;
    authFetch.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const view = await mount();
    window.dispatchEvent(new CustomEvent(event, { detail: { permissions: [] } }));
    resolve(ok());
    await settle(view);
    expect(view.shadowRoot.querySelector("tbody")).toBeNull();
    expect(view.shadowRoot.textContent).toMatch(/已清理|已失效，日志已清理/);
  },
);
it.each([401, 403])("does not display error JSON as evidence (%s)", async (status) => {
  authFetch.mockResolvedValue({ ok: false, status, json: async () => snapshot });
  const view = await mount();
  expect(view.shadowRoot.textContent).toContain("无权读取");
  expect(view.shadowRoot.querySelector("tbody")).toBeNull();
});
it("rejects malformed responses", async () => {
  authFetch.mockResolvedValue(ok([]));
  const view = await mount();
  expect(view.shadowRoot.textContent).toContain("响应不完整");
});
