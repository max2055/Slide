import { describe, expect, it } from "vitest";
import {
  FLOATING_ICON_SIZE,
  POPOVER_GAP,
  VIEWPORT_EDGE_MARGIN,
  clampFloatingPosition,
  computeNonOccludingPopoverRect,
  defaultFloatingPosition,
} from "./layout.ts";

function minSeparation(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
): number {
  const dx = Math.max(a.left - b.right, b.left - a.right, 0);
  const dy = Math.max(a.top - b.bottom, b.top - a.bottom, 0);
  return Math.max(dx, dy);
}

describe("floating assistant layout geometry", () => {
  it("clamps out-of-bounds positions into viewport safe margins", () => {
    const vp = { width: 1440, height: 900 };
    expect(clampFloatingPosition({ x: -100, y: -50 }, vp)).toEqual({
      x: VIEWPORT_EDGE_MARGIN,
      y: VIEWPORT_EDGE_MARGIN,
    });
    expect(clampFloatingPosition({ x: 5000, y: 5000 }, vp)).toEqual({
      x: 1440 - FLOATING_ICON_SIZE - VIEWPORT_EDGE_MARGIN,
      y: 900 - FLOATING_ICON_SIZE - VIEWPORT_EDGE_MARGIN,
    });
    const def = defaultFloatingPosition(vp);
    expect(def.x).toBe(1440 - FLOATING_ICON_SIZE - 24);
    expect(def.y).toBe(900 - FLOATING_ICON_SIZE - 24);
  });

  it.each([
    { width: 1366, height: 768 },
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 },
    { width: 420, height: 740 },
  ])("never overlaps or crowds the icon at %j across corners, edges, and center", (vp) => {
    const maxX = Math.max(VIEWPORT_EDGE_MARGIN, vp.width - FLOATING_ICON_SIZE - VIEWPORT_EDGE_MARGIN);
    const maxY = Math.max(VIEWPORT_EDGE_MARGIN, vp.height - FLOATING_ICON_SIZE - VIEWPORT_EDGE_MARGIN);
    const midX = Math.round(maxX / 2);
    const midY = Math.round(maxY / 2);
    const positions = [
      { x: VIEWPORT_EDGE_MARGIN, y: VIEWPORT_EDGE_MARGIN },
      { x: maxX, y: VIEWPORT_EDGE_MARGIN },
      { x: VIEWPORT_EDGE_MARGIN, y: maxY },
      { x: maxX, y: maxY },
      { x: midX, y: VIEWPORT_EDGE_MARGIN },
      { x: midX, y: maxY },
      { x: VIEWPORT_EDGE_MARGIN, y: midY },
      { x: maxX, y: midY },
      { x: midX, y: midY },
    ];

    for (const rawPos of positions) {
      const iconPos = clampFloatingPosition(rawPos, vp);
      const pop = computeNonOccludingPopoverRect(iconPos, { width: 360, height: 340 }, vp);
      const iconRect = {
        left: iconPos.x,
        top: iconPos.y,
        right: iconPos.x + FLOATING_ICON_SIZE,
        bottom: iconPos.y + FLOATING_ICON_SIZE,
      };
      const width = Math.min(360, pop.maxWidth);
      const height = Math.min(340, pop.maxHeight);
      const popRect = {
        left: pop.left,
        top: pop.top,
        right: pop.left + width,
        bottom: pop.top + height,
      };
      expect(minSeparation(iconRect, popRect)).toBeGreaterThanOrEqual(POPOVER_GAP);
      expect(popRect.left).toBeGreaterThanOrEqual(VIEWPORT_EDGE_MARGIN);
      expect(popRect.top).toBeGreaterThanOrEqual(VIEWPORT_EDGE_MARGIN);
      expect(popRect.right).toBeLessThanOrEqual(vp.width - VIEWPORT_EDGE_MARGIN + 1);
      expect(popRect.bottom).toBeLessThanOrEqual(vp.height - VIEWPORT_EDGE_MARGIN + 1);
    }
  });
});
