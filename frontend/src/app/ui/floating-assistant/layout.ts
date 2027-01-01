export interface FloatingPosition {
  x: number;
  y: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface PopoverSize {
  width: number;
  height: number;
}

export type PopoverPlacement = "left" | "right" | "top" | "bottom";

export interface PopoverRect {
  left: number;
  top: number;
  maxWidth: number;
  maxHeight: number;
  placement: PopoverPlacement;
}

export const FLOATING_ICON_SIZE = 46;
export const VIEWPORT_EDGE_MARGIN = 12;
export const POPOVER_GAP = 10;
export const POPOVER_DEFAULT_WIDTH = 360;
export const POPOVER_DEFAULT_MAX_HEIGHT = 480;
export const POPOVER_MIN_HORIZONTAL_WIDTH = 280;
const DEFAULT_BOTTOM_RIGHT_INSET = 24;

function normalizeViewport(viewport: ViewportSize): ViewportSize {
  return {
    width: Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 1440,
    height: Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 900,
  };
}

export function clampFloatingPosition(pos: FloatingPosition, viewport: ViewportSize): FloatingPosition {
  const vp = normalizeViewport(viewport);
  const maxX = Math.max(VIEWPORT_EDGE_MARGIN, vp.width - FLOATING_ICON_SIZE - VIEWPORT_EDGE_MARGIN);
  const maxY = Math.max(VIEWPORT_EDGE_MARGIN, vp.height - FLOATING_ICON_SIZE - VIEWPORT_EDGE_MARGIN);
  const rawX = Number.isFinite(pos.x) ? pos.x : maxX;
  const rawY = Number.isFinite(pos.y) ? pos.y : maxY;
  return {
    x: Math.round(Math.max(VIEWPORT_EDGE_MARGIN, Math.min(maxX, rawX))),
    y: Math.round(Math.max(VIEWPORT_EDGE_MARGIN, Math.min(maxY, rawY))),
  };
}

export function defaultFloatingPosition(viewport: ViewportSize): FloatingPosition {
  const vp = normalizeViewport(viewport);
  return clampFloatingPosition(
    {
      x: vp.width - FLOATING_ICON_SIZE - DEFAULT_BOTTOM_RIGHT_INSET,
      y: vp.height - FLOATING_ICON_SIZE - DEFAULT_BOTTOM_RIGHT_INSET,
    },
    vp,
  );
}

/**
 * Guarantees `PopoverRect ∩ IconRect = ∅` with at least `POPOVER_GAP` separation
 * without ever moving the floating icon itself.
 */
export function computeNonOccludingPopoverRect(
  iconPos: FloatingPosition,
  popoverSize: PopoverSize,
  viewport: ViewportSize,
): PopoverRect {
  const vp = normalizeViewport(viewport);
  const icon = clampFloatingPosition(iconPos, vp);
  const iconRight = icon.x + FLOATING_ICON_SIZE;
  const iconBottom = icon.y + FLOATING_ICON_SIZE;

  const desiredWidth = Math.max(120, Number.isFinite(popoverSize.width) ? popoverSize.width : POPOVER_DEFAULT_WIDTH);
  const desiredHeight = Math.max(100, Number.isFinite(popoverSize.height) ? popoverSize.height : POPOVER_DEFAULT_MAX_HEIGHT);

  const spaceLeft = Math.max(0, icon.x - POPOVER_GAP - VIEWPORT_EDGE_MARGIN);
  const spaceRight = Math.max(0, vp.width - (iconRight + POPOVER_GAP) - VIEWPORT_EDGE_MARGIN);
  const maxHorizontalSpace = Math.max(spaceLeft, spaceRight);
  const horizontalThreshold = Math.min(desiredWidth, POPOVER_MIN_HORIZONTAL_WIDTH);

  if (maxHorizontalSpace >= horizontalThreshold) {
    const placement: PopoverPlacement = spaceLeft >= spaceRight ? "left" : "right";
    const availableW = placement === "left" ? spaceLeft : spaceRight;
    const width = Math.min(desiredWidth, availableW);
    const maxHeight = Math.max(120, Math.min(POPOVER_DEFAULT_MAX_HEIGHT, vp.height - VIEWPORT_EDGE_MARGIN * 2));
    const effectiveHeight = Math.min(desiredHeight, maxHeight);
    const left = placement === "left" ? icon.x - POPOVER_GAP - width : iconRight + POPOVER_GAP;
    const maxTop = Math.max(VIEWPORT_EDGE_MARGIN, vp.height - effectiveHeight - VIEWPORT_EDGE_MARGIN);
    const top = Math.max(VIEWPORT_EDGE_MARGIN, Math.min(maxTop, iconBottom - effectiveHeight));
    return {
      left: Math.round(left),
      top: Math.round(top),
      maxWidth: Math.round(availableW),
      maxHeight: Math.round(maxHeight),
      placement,
    };
  }

  // Narrow viewport fallback when icon is horizontally centered: place strictly above or below.
  const spaceAbove = Math.max(0, icon.y - POPOVER_GAP - VIEWPORT_EDGE_MARGIN);
  const spaceBelow = Math.max(0, vp.height - (iconBottom + POPOVER_GAP) - VIEWPORT_EDGE_MARGIN);
  const placement: PopoverPlacement = spaceAbove >= spaceBelow ? "top" : "bottom";
  const availableH = placement === "top" ? spaceAbove : spaceBelow;
  const maxWidth = Math.max(160, Math.min(desiredWidth, vp.width - VIEWPORT_EDGE_MARGIN * 2));
  const width = Math.min(desiredWidth, maxWidth);
  const effectiveHeight = Math.min(desiredHeight, availableH);
  const maxLeft = Math.max(VIEWPORT_EDGE_MARGIN, vp.width - width - VIEWPORT_EDGE_MARGIN);
  const left = Math.max(VIEWPORT_EDGE_MARGIN, Math.min(maxLeft, icon.x + FLOATING_ICON_SIZE / 2 - width / 2));
  const top = placement === "top" ? icon.y - POPOVER_GAP - effectiveHeight : iconBottom + POPOVER_GAP;

  return {
    left: Math.round(left),
    top: Math.round(top),
    maxWidth: Math.round(maxWidth),
    maxHeight: Math.round(Math.max(80, Math.min(POPOVER_DEFAULT_MAX_HEIGHT, availableH))),
    placement,
  };
}
