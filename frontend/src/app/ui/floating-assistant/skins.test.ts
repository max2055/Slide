import { html, render } from "lit";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_FLOATING_ASSISTANT_SKIN,
  listFloatingAssistantSkins,
  registerFloatingAssistantSkin,
  resolveFloatingAssistantSkin,
  type FloatingAssistantVisualState,
} from "./skins.ts";

const ALL_STATES: FloatingAssistantVisualState[] = [
  "standby",
  "focused",
  "running",
  "attention",
  "unknown",
];

describe("floating assistant skin registry", () => {
  it("defaults to squircle5 and registers all 3 built-in hardware skins", () => {
    expect(DEFAULT_FLOATING_ASSISTANT_SKIN).toBe("squircle5");
    const ids = listFloatingAssistantSkins().map((s) => s.id);
    expect(ids).toEqual(expect.arrayContaining(["squircle5", "dial", "matrix3"]));
    expect(resolveFloatingAssistantSkin().id).toBe("squircle5");
    expect(resolveFloatingAssistantSkin("non-existent-skin").id).toBe("squircle5");
    expect(resolveFloatingAssistantSkin("  dial  ").id).toBe("dial");
  });

  it("renders pure geometric text-free SVGs for every built-in skin and state", () => {
    for (const skin of listFloatingAssistantSkins()) {
      for (const state of ALL_STATES) {
        const container = document.createElement("div");
        render(skin.render(state, 46), container);
        const svg = container.querySelector("svg");
        expect(svg, `${skin.id}:${state} should render svg`).not.toBeNull();
        expect(svg!.getAttribute("width")).toBe("46");
        expect(svg!.getAttribute("height")).toBe("46");
        expect(container.querySelectorAll("text").length, `${skin.id}:${state} must stay text-free`).toBe(0);
        expect((container.textContent ?? "").trim()).toBe("");
      }
    }
  });

  it("only pulses during running state and supports registering custom skins", () => {
    for (const skinId of ["squircle5", "dial", "matrix3"]) {
      const skin = resolveFloatingAssistantSkin(skinId);
      for (const state of ALL_STATES) {
        const container = document.createElement("div");
        render(skin.render(state, 46), container);
        const pulseCount = container.querySelectorAll(".fa-calm-pulse").length;
        if (state === "running") expect(pulseCount, `${skinId}:running`).toBeGreaterThan(0);
        else expect(pulseCount, `${skinId}:${state}`).toBe(0);
      }
    }

    registerFloatingAssistantSkin({
      id: "test-custom-ring",
      name: "自定义环",
      description: "测试扩展皮肤",
      render: (_state, size = 46) => html`<svg width=${size} height=${size} viewBox="0 0 46 46"></svg>`,
    });
    expect(resolveFloatingAssistantSkin("test-custom-ring").id).toBe("test-custom-ring");
    expect(() =>
      registerFloatingAssistantSkin({
        id: "   ",
        name: "Invalid",
        description: "Invalid",
        render: () => html`<svg></svg>`,
      }),
    ).toThrow();
  });
});
