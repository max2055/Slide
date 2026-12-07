export const desktopViewport = { width: 1440, height: 900 };

// Baseline reproduces the previous selection even if a layout run was requested.
export const scopeBaseline = process.env.CI_SCOPE_BASELINE === '1';
export const visualCompat = !scopeBaseline && process.env.CI_VISUAL_COMPAT === '1';
export const includeLegacyViewports = scopeBaseline || visualCompat;
export const includeLayoutMatrix = scopeBaseline || process.env.CI_LAYOUT_MATRIX === '1';
