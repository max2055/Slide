import { beforeEach, describe, expect, it, vi } from "vitest";
import { preferencesAPI } from "../../api/preferences.ts";
import { loadSettings, saveSettings } from "./storage.ts";

const SETTINGS_KEY = "slide.control.settings.v1:default";

describe("loadSettings chat session migration", () => {
  beforeEach(() => {
    const values = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
        clear: () => values.clear(),
        key: (index: number) => [...values.keys()][index] ?? null,
        get length() {
          return values.size;
        },
      } satisfies Storage,
    });
  });

  it("does not restore the legacy main key as a server chat session", () => {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ sessionKey: "main", lastActiveSessionKey: "agent:main:main" }),
    );

    const settings = loadSettings();

    expect(settings.sessionKey).toBe("");
    expect(settings.lastActiveSessionKey).toBe("");
  });

  it("round-trips accent and button palette choices", () => {
    const settings = loadSettings();
    settings.accentColor = "#14b8a6";
    settings.btnPalette = { primaryBg: "#14b8a6", primaryColor: "#ffffff" };

    saveSettings(settings);

    expect(loadSettings()).toMatchObject({
      accentColor: "#14b8a6",
      btnPalette: { primaryBg: "#14b8a6", primaryColor: "#ffffff" },
    });
  });

  it("coalesces rapid back-to-back saveSettings updates so stale snapshots cannot overwrite newer preferences", async () => {
    localStorage.setItem("token", "test-token");
    const saveSpy = vi.spyOn(preferencesAPI, "savePreferences").mockResolvedValue({ success: true });
    try {
      const base = loadSettings();
      saveSettings({ ...base, floatingAssistantSkin: "squircle5", floatingAssistantPosition: { x: 660, y: 357 } });
      saveSettings({ ...base, floatingAssistantSkin: "squircle5", floatingAssistantPosition: null });

      await new Promise((r) => setTimeout(r, 20));

      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(saveSpy.mock.calls[0][0]).toMatchObject({
        floatingAssistantSkin: "squircle5",
        floatingAssistantPosition: null,
      });
    } finally {
      saveSpy.mockRestore();
    }
  });
});
