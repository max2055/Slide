import { css, html, svg, type TemplateResult } from "lit";

export type FloatingAssistantVisualState =
  | "standby"
  | "focused"
  | "running"
  | "attention"
  | "unknown";

export interface FloatingAssistantSkinDefinition {
  id: string;
  name: string;
  description: string;
  render: (state: FloatingAssistantVisualState, size?: number) => TemplateResult;
}

export const DEFAULT_FLOATING_ASSISTANT_SKIN = "squircle5";

export const FLOATING_VISUAL_STATE_META: ReadonlyArray<{
  state: FloatingAssistantVisualState;
  label: string;
  description: string;
}> = [
  { state: "standby", label: "空白待命", description: "当前处于设置、文档等无具体资产上下文的页面，无后台任务。" },
  { state: "focused", label: "上下文对焦", description: "已识别当前页的数据库、服务器、网络设备、告警或 SQL 工作台上下文。" },
  { state: "running", label: "后台取证中", description: "活跃会话或后台任务正在生成回复或调用只读工具（唯一低频动态）。" },
  { state: "attention", label: "待人工介入", description: "存在待审批工具调用，或工作台存在待审批计划、待核实回执、待验证恢复。" },
  { state: "unknown", label: "断连 / 回执未知", description: "实时连接中断或上次发送/执行回执尚未确认，绝不用正常态掩盖未知。" },
];

/** Shared keyframes for skins; honors prefers-reduced-motion and global :root[data-reduce-animations]. */
export const floatingAssistantSkinStyles = css`
  @keyframes faCalmPulse {
    0%, 100% { opacity: 0.34; }
    50% { opacity: 1; }
  }
  .fa-calm-pulse {
    animation: faCalmPulse 1.6s ease-in-out infinite;
  }
  @media (prefers-reduced-motion: reduce) {
    .fa-calm-pulse { animation: none; opacity: 0.85; }
  }
  :host([data-reduce-animations="true"]) .fa-calm-pulse {
    animation: none;
    opacity: 0.85;
  }
`;

const SQUIRCLE5_PATTERNS: Record<FloatingAssistantVisualState, ReadonlySet<number>> = {
  standby: new Set([12]),
  focused: new Set([2, 7, 10, 11, 12, 13, 14, 17, 22]),
  running: new Set([6, 11, 16, 7, 12, 17, 8, 13, 18, 14]),
  attention: new Set([6, 11, 16, 8, 13, 18]),
  unknown: new Set([6, 7, 8, 11, 13, 16, 17, 18]),
};

function renderSquircle5(state: FloatingAssistantVisualState, size = 46): TemplateResult {
  const activeSet = SQUIRCLE5_PATTERNS[state];
  const housingStroke = state === "attention" ? "#d97706" : "#475569";
  const pinColor =
    state === "attention"
      ? "#f59e0b"
      : state === "running"
        ? "#14b8a6"
        : state === "focused"
          ? "#3b82f6"
          : "#475569";
  const activeFill =
    state === "attention"
      ? "#f59e0b"
      : state === "running"
        ? "#2dd4bf"
        : state === "focused"
          ? "#60a5fa"
          : "#94a3b8";

  const dots = [];
  for (let row = 0; row < 5; row++) {
    for (let col = 0; col < 5; col++) {
      const idx = row * 5 + col;
      const isActive = activeSet.has(idx);
      const x = (14.2 + col * 4.4 - 1.3).toFixed(1);
      const y = (14.2 + row * 4.4 - 1.3).toFixed(1);
      const isPulsing = state === "running" && (idx === 8 || idx === 14 || idx === 18);
      dots.push(svg`<rect
        x=${x}
        y=${y}
        width="2.6"
        height="2.6"
        rx="0.6"
        fill=${isActive ? activeFill : "#1e293b"}
        class=${isPulsing ? "fa-calm-pulse" : ""}
      />`);
    }
  }

  return html`<svg width=${size} height=${size} viewBox="0 0 46 46" aria-hidden="true">
    <rect x="2" y="2" width="42" height="42" rx="10" fill="#1e293b" stroke=${housingStroke} stroke-width="1.5" />
    <circle cx="8" cy="8" r="1.3" fill=${pinColor} />
    <circle cx="38" cy="8" r="1.3" fill=${pinColor} />
    <circle cx="8" cy="38" r="1.3" fill=${pinColor} />
    <circle cx="38" cy="38" r="1.3" fill=${pinColor} />
    <circle cx="23" cy="23" r="15.5" fill="#090d16" stroke="#334155" stroke-width="1.2" />
    ${dots}
  </svg>`;
}

function renderDial(state: FloatingAssistantVisualState, size = 46): TemplateResult {
  const litCount =
    state === "running"
      ? 7
      : state === "attention"
        ? 12
        : state === "focused"
          ? 3
          : state === "standby"
            ? 1
            : 0;
  const accent =
    state === "attention"
      ? "#d97706"
      : state === "running"
        ? "#0d9488"
        : state === "focused"
          ? "#265f99"
          : "#64748b";
  const ringStroke = state === "attention" ? "#d97706" : "#94a3b8";

  const ticks = [];
  for (let i = 0; i < 12; i++) {
    const rad = ((i * 30 - 90) * Math.PI) / 180;
    const x1 = (23 + Math.cos(rad) * 16.5).toFixed(1);
    const y1 = (23 + Math.sin(rad) * 16.5).toFixed(1);
    const x2 = (23 + Math.cos(rad) * 20).toFixed(1);
    const y2 = (23 + Math.sin(rad) * 20).toFixed(1);
    let color = "#cbd5e1";
    let isPulsing = false;
    if (state === "unknown") {
      color = i % 2 === 0 ? "#64748b" : "#e2e8f0";
    } else if (i < litCount) {
      color = accent;
      if (state === "running" && i === litCount - 1) isPulsing = true;
    }
    ticks.push(svg`<line
      x1=${x1}
      y1=${y1}
      x2=${x2}
      y2=${y2}
      stroke=${color}
      stroke-width="2.2"
      stroke-linecap="round"
      class=${isPulsing ? "fa-calm-pulse" : ""}
    />`);
  }

  let center;
  if (state === "focused") {
    center = svg`
      <circle cx="23" cy="23" r="5.5" fill="none" stroke="#265f99" stroke-width="1.8" />
      <circle cx="23" cy="23" r="2.2" fill="#265f99" />
    `;
  } else if (state === "running") {
    center = svg`
      <circle cx="23" cy="23" r="6" fill="none" stroke="#0d9488" stroke-width="1.8" stroke-dasharray="18 10" />
      <circle cx="23" cy="23" r="2.5" fill="#0d9488" class="fa-calm-pulse" />
    `;
  } else if (state === "attention") {
    center = svg`
      <rect x="19" y="17.5" width="3" height="11" rx="1" fill="#d97706" />
      <rect x="24" y="17.5" width="3" height="11" rx="1" fill="#d97706" />
    `;
  } else if (state === "unknown") {
    center = svg`
      <circle cx="23" cy="23" r="5.5" fill="none" stroke="#64748b" stroke-width="1.6" stroke-dasharray="2.5 2" />
    `;
  } else {
    center = svg`<circle cx="23" cy="23" r="3" fill="#94a3b8" />`;
  }

  return html`<svg width=${size} height=${size} viewBox="0 0 46 46" aria-hidden="true">
    <circle cx="23" cy="23" r="21.8" fill="#ffffff" stroke=${ringStroke} stroke-width="1.4" />
    <circle cx="23" cy="23" r="13.2" fill="#f8fafc" stroke="#e2e8f0" stroke-width="1" />
    ${ticks}
    ${center}
  </svg>`;
}

const MATRIX3_PATTERNS: Record<FloatingAssistantVisualState, ReadonlySet<number>> = {
  standby: new Set([4]),
  focused: new Set([0, 2, 4, 6, 8]),
  running: new Set([3, 4, 5]),
  attention: new Set([0, 1, 2, 6, 7, 8]),
  unknown: new Set([1, 3, 5, 7]),
};

function renderMatrix3(state: FloatingAssistantVisualState, size = 46): TemplateResult {
  const activeSet = MATRIX3_PATTERNS[state];
  const housingStroke = state === "attention" ? "#d97706" : "#475569";
  const activeFill =
    state === "attention"
      ? "#f59e0b"
      : state === "running"
        ? "#2dd4bf"
        : state === "focused"
          ? "#60a5fa"
          : "#94a3b8";

  const dots = [];
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      const idx = row * 3 + col;
      const isActive = activeSet.has(idx);
      const x = 14 + col * 9 - 2.4;
      const y = 14 + row * 9 - 2.4;
      const isPulsing = state === "running" && idx === 5;
      dots.push(svg`<rect
        x=${x}
        y=${y}
        width="4.8"
        height="4.8"
        rx="1"
        fill=${isActive ? activeFill : "#334155"}
        class=${isPulsing ? "fa-calm-pulse" : ""}
      />`);
    }
  }

  return html`<svg width=${size} height=${size} viewBox="0 0 46 46" aria-hidden="true">
    <rect x="2" y="2" width="42" height="42" rx="10" fill="#0f172a" stroke=${housingStroke} stroke-width="1.5" />
    <rect x="5" y="5" width="36" height="36" rx="7" fill="#1e293b" stroke="#334155" stroke-width="1" />
    ${dots}
  </svg>`;
}

const skinRegistry = new Map<string, FloatingAssistantSkinDefinition>();

export function registerFloatingAssistantSkin(def: FloatingAssistantSkinDefinition): void {
  const id = def.id.trim();
  if (!id) throw new Error("Floating assistant skin id must be non-empty");
  skinRegistry.set(id, { ...def, id });
}

export function listFloatingAssistantSkins(): FloatingAssistantSkinDefinition[] {
  return [...skinRegistry.values()];
}

export function resolveFloatingAssistantSkin(id?: string | null): FloatingAssistantSkinDefinition {
  const normalized = typeof id === "string" ? id.trim() : "";
  if (normalized && skinRegistry.has(normalized)) return skinRegistry.get(normalized)!;
  return skinRegistry.get(DEFAULT_FLOATING_ASSISTANT_SKIN)!;
}

registerFloatingAssistantSkin({
  id: "squircle5",
  name: "外方内圆 5×5 点阵芯块",
  description: "默认样式。深色微倒角硬件底座与四角铆钉微灯，内嵌 5×5 高密度无字点阵视窗。",
  render: renderSquircle5,
});

registerFloatingAssistantSkin({
  id: "dial",
  name: "精密步进盘",
  description: "浅色圆形表盘与 12 段离散刻度环，中心纯几何态核，契合浅色界面与仪器读感。",
  render: renderDial,
});

registerFloatingAssistantSkin({
  id: "matrix3",
  name: "机柜 3×3 点阵块",
  description: "服务器前面板风格 3×3 物理导光点阵，状态阵型对比强烈、一目了然。",
  render: renderMatrix3,
});
