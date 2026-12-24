import type { IconName } from "../../icons.js";
import { normalizeLowercaseStringOrEmpty, normalizeOptionalString } from "./string-coerce.ts";

export type ToolDisplay = {
  name: string;
  icon: IconName;
  title: string;
  label: string;
  verb?: string;
  detail?: string;
};

const GIT_SUBS = new Map<string, string>([
  ["status", "check git status"], ["diff", "check git diff"], ["log", "view git history"],
  ["show", "show git object"], ["branch", "list git branches"], ["checkout", "switch git branch"],
  ["switch", "switch git branch"], ["commit", "create git commit"], ["pull", "pull git changes"],
  ["push", "push git changes"], ["fetch", "fetch git changes"], ["merge", "merge git changes"],
  ["rebase", "rebase git branch"], ["add", "stage git changes"], ["restore", "restore git files"],
  ["reset", "reset git state"], ["stash", "stash git changes"],
]);

const PKG_SUBS = new Map<string, string>([
  ["install", "install dependencies"], ["test", "run tests"], ["build", "run build"],
  ["start", "start app"], ["lint", "run lint"],
]);

const KNOWN_SUMMARY_PREFIXES = [
  "check git", "view git", "show git", "list git", "switch git", "create git", "pull git",
  "push git", "fetch git", "merge git", "rebase git", "stage git", "restore git", "reset git",
  "stash git", "search ", "find files", "list files", "show first", "show last", "print line",
  "print text", "copy ", "move ", "remove ", "create folder", "create file", "fetch http",
  "install dependencies", "run tests", "run build", "start app", "run lint", "run node ",
  "run python", "run ruby", "run php", "run sed", "run git ", "run npm ", "run pnpm ",
  "run yarn ", "run bun ", "check js syntax",
];

function stripOuterQuotes(value: string | undefined): string | undefined {
  if (!value) return value;
  const t = value.trim();
  return t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))
    ? t.slice(1, -1).trim()
    : t;
}

function splitShellWords(input: string | undefined, maxWords = 48): string[] {
  if (!input) return [];
  const words: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (const ch of input) {
    if (escaped) { current += ch; escaped = false; continue; }
    if (ch === "\\") { escaped = true; continue; }
    if (quote) { if (ch === quote) quote = undefined; else current += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (!current) continue;
      words.push(current);
      if (words.length >= maxWords) return words;
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) words.push(current);
  return words;
}

function binaryName(token: string | undefined): string | undefined {
  if (!token) return undefined;
  const cleaned = stripOuterQuotes(token) ?? token;
  return normalizeLowercaseStringOrEmpty(cleaned.split("/").at(-1) ?? cleaned);
}

function optionValue(words: string[], names: string[]): string | undefined {
  const lookup = new Set(names);
  for (let i = 0; i < words.length; i++) {
    const token = words[i];
    if (!token) continue;
    if (lookup.has(token)) {
      const value = words[i + 1];
      if (value && (!value.startsWith("-") || /^-\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value))) return value;
      continue;
    }
    for (const name of names) {
      if (name.startsWith("--") && token.startsWith(`${name}=`)) return token.slice(name.length + 1);
    }
  }
  return undefined;
}

function positionalArgs(words: string[], from = 1, optionsWithValue: string[] = []): string[] {
  const args: string[] = [];
  const takesValue = new Set(optionsWithValue);
  for (let i = from; i < words.length; i++) {
    const token = words[i];
    if (!token) continue;
    if (token === "--") { args.push(...words.slice(i + 1).filter(Boolean)); break; }
    if (token.startsWith("--")) { if (!token.includes("=") && takesValue.has(token)) i++; continue; }
    if (token.startsWith("-")) { if (takesValue.has(token)) i++; continue; }
    args.push(token);
  }
  return args;
}

function trimLeadingEnv(words: string[]): string[] {
  if (!words.length) return words;
  let i = 0;
  if (binaryName(words[0]) === "env") {
    words = [...words];
    i = 1;
    let ended = false;
    while (i < words.length) {
      const token = words[i];
      if (!token) break;
      if (!ended && token === "--") { ended = true; i++; continue; }
      if (!ended && (token === "-u" || token === "--unset" || token === "-C" || token === "--chdir")) { i += 2; continue; }
      if (!ended && (token.startsWith("-S") || token === "--split-string" || token.startsWith("--split-string="))) {
        const separate = token === "-S" || token === "--split-string";
        const val = separate ? words[i + 1] : token.startsWith("-S") ? token.slice(2) : token.slice("--split-string=".length);
        words.splice(i, separate ? 2 : 1, ...splitShellWords(val));
        continue;
      }
      if (!ended && token.startsWith("-")) { i++; continue; }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) { i++; continue; }
      break;
    }
    return words.slice(i);
  }
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
  return words.slice(i);
}

function scanTopLevel(cmd: string, visit: (ch: string, idx: number) => boolean | void): void {
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) { escaped = false; continue; }
    if (ch === "\\") { escaped = true; continue; }
    if (quote) { if (ch === quote) quote = undefined; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (visit(ch, i) === false) return;
  }
}

function splitTopLevel(cmd: string, mode: "stages" | "pipes"): string[] {
  const parts: string[] = [];
  let start = 0;
  scanTopLevel(cmd, (ch, i) => {
    if (mode === "stages") {
      if (ch === ";") { parts.push(cmd.slice(start, i)); start = i + 1; }
      else if ((ch === "&" || ch === "|") && cmd[i + 1] === ch) { parts.push(cmd.slice(start, i)); start = i + 2; }
    } else if (ch === "|" && cmd[i - 1] !== "|" && cmd[i + 1] !== "|") {
      parts.push(cmd.slice(start, i)); start = i + 1;
    }
  });
  parts.push(cmd.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

function stripShellPreamble(command: string): { command: string; chdirPath?: string } {
  let rest = command.trim();
  let chdirPath: string | undefined;
  for (let i = 0; i < 4; i++) {
    let first: { index: number; length: number; isOr?: boolean } | undefined;
    scanTopLevel(rest, (ch, idx) => {
      if (ch === "&" && rest[idx + 1] === "&") { first = { index: idx, length: 2 }; return false; }
      if (ch === "|" && rest[idx + 1] === "|") { first = { index: idx, length: 2, isOr: true }; return false; }
      if (ch === ";" || ch === "\n") { first = { index: idx, length: 1 }; return false; }
      return undefined;
    });
    const head = (first ? rest.slice(0, first.index) : rest).trim();
    const bin = binaryName(splitShellWords(head, 3)[0]);
    const isChdir = (first ? !first.isOr : i > 0) && (bin === "cd" || bin === "pushd" || bin === "popd");
    if (!isChdir && !head.startsWith("set ") && !head.startsWith("export ") && !head.startsWith("unset ")) break;
    if (isChdir) chdirPath = bin === "popd" ? undefined : (splitShellWords(head, 3)[1] || chdirPath);
    rest = first ? rest.slice(first.index + first.length).trimStart() : "";
    if (!rest) break;
  }
  return { command: rest.trim(), chdirPath };
}

function unwrapShellWrapper(command: string): string {
  const words = splitShellWords(command, 10);
  const bin = binaryName(words[0]);
  if (words.length < 3 || !["bash", "sh", "zsh", "fish"].includes(bin ?? "")) return command;
  const flagIdx = words.findIndex((t, i) => i > 0 && (t === "-c" || t === "-lc" || t === "-ic"));
  if (flagIdx === -1) return command;
  const inner = words.slice(flagIdx + 1).join(" ").trim();
  return inner ? (stripOuterQuotes(inner) ?? command) : command;
}

function summarizeKnownExec(words: string[]): string {
  if (!words.length) return "run command";
  const bin = binaryName(words[0]) ?? "command";
  if (bin === "git") {
    const gitCwd = optionValue(words, ["-C"]);
    const sub = positionalArgs(words, 1, ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"])[0];
    const mapped = sub ? GIT_SUBS.get(sub) : undefined;
    if (mapped) return mapped;
    if (!sub || sub.startsWith("/") || sub.startsWith("~") || sub.includes("/")) return gitCwd ? `run git command in ${gitCwd}` : "run git command";
    return `run git ${sub}`;
  }
  if (bin === "npm" || bin === "pnpm" || bin === "yarn" || bin === "bun") {
    const pos = positionalArgs(words, 1, ["--prefix", "-C", "--cwd", "--config"]);
    const sub = pos[0] ?? "command";
    if (sub === "run") return pos[1] ? `run ${pos[1]}` : "run script";
    return PKG_SUBS.get(sub) ?? `run ${bin} ${sub}`;
  }
  if (bin === "head" || bin === "tail") {
    const lines = optionValue(words, ["-n", "--lines"]) ?? words.slice(1).find((t) => /^-\d+$/.test(t))?.slice(1);
    const pos = positionalArgs(words, 1, ["-n", "--lines"]);
    const target = pos.length === 1 && /^\d+$/.test(pos[0]) ? undefined : pos.at(-1);
    const side = bin === "head" ? "first" : "last";
    const unit = lines === "1" ? "line" : "lines";
    return lines && target ? `show ${side} ${lines} ${unit} of ${target}` : lines ? `show ${side} ${lines} ${unit}` : target ? `show ${target}` : `show ${bin} output`;
  }
  if (bin === "grep" || bin === "rg" || bin === "ripgrep") {
    const pos = positionalArgs(words, 1, ["-e", "--regexp", "-f", "--file", "-m", "--max-count", "-A", "--after-context", "-B", "--before-context", "-C", "--context"]);
    const pattern = optionValue(words, ["-e", "--regexp"]) ?? pos[0];
    const target = pos.length > 1 ? pos.at(-1) : undefined;
    return pattern ? (target ? `search "${pattern}" in ${target}` : `search "${pattern}"`) : "search text";
  }
  if (bin === "find") {
    const path = words[1] && !words[1].startsWith("-") ? words[1] : ".";
    const name = optionValue(words, ["-name", "-iname"]);
    return name ? `find files named "${name}" in ${path}` : `find files in ${path}`;
  }
  if (bin === "ls") { const t = positionalArgs(words, 1)[0]; return t ? `list files in ${t}` : "list files"; }
  if (bin === "cat") { const t = positionalArgs(words, 1)[0]; return t ? `show ${t}` : "show output"; }
  if (bin === "printf" || bin === "echo") return "print text";
  if (bin === "cp" || bin === "mv") {
    const [src, dst] = positionalArgs(words, 1, ["-t", "--target-directory", "-S", "--suffix"]);
    const action = bin === "cp" ? "copy" : "move";
    return src && dst ? `${action} ${src} to ${dst}` : src ? `${action} ${src}` : `${action} files`;
  }
  if (bin === "rm") { const t = positionalArgs(words, 1)[0]; return t ? `remove ${t}` : "remove files"; }
  if (bin === "mkdir") { const t = positionalArgs(words, 1)[0]; return t ? `create folder ${t}` : "create folder"; }
  if (bin === "touch") { const t = positionalArgs(words, 1)[0]; return t ? `create file ${t}` : "create file"; }
  if (bin === "curl" || bin === "wget") { const u = words.find((t) => /^https?:\/\//i.test(t)); return u ? `fetch ${u}` : "fetch url"; }
  if (bin === "node" || bin === "python" || bin === "python3" || bin === "ruby" || bin === "php") {
    if (words.slice(1).some((t) => t.startsWith("<<"))) return `run ${bin} inline script (heredoc)`;
    if ((bin === "node" && optionValue(words, ["-e", "--eval"]) !== undefined) || ((bin === "python" || bin === "python3") && optionValue(words, ["-c"]) !== undefined)) {
      return `run ${bin} inline script`;
    }
    const script = positionalArgs(words, 1, bin === "node" ? ["-e", "--eval", "-m"] : ["-c", "-e", "--eval", "-m"])[0];
    if (!script) return `run ${bin}`;
    if (bin === "node") return `${words.includes("--check") || words.includes("-c") ? "check js syntax for" : "run node script"} ${script}`;
    return `run ${bin} ${script}`;
  }
  const arg = positionalArgs(words, 1)[0];
  return arg && arg.length <= 48 && /^[A-Za-z0-9._/-]+$/.test(arg) ? `run ${bin} ${arg}` : `run ${bin}`;
}

function isGenericSummary(summary: string): boolean {
  return summary === "run command" || (summary.startsWith("run ") && !KNOWN_SUMMARY_PREFIXES.some((p) => summary.startsWith(p)));
}

function summarizeExecCommand(command: string): { text: string; chdirPath?: string; allGeneric?: boolean } | undefined {
  const { command: cleaned, chdirPath } = stripShellPreamble(command);
  if (!cleaned) return chdirPath ? { text: "", chdirPath } : undefined;
  const stages = splitTopLevel(cleaned, "stages");
  if (!stages.length) return undefined;
  const summaries = stages.map((stage) => {
    const pipes = splitTopLevel(stage, "pipes");
    if (pipes.length > 1) {
      const first = summarizeKnownExec(trimLeadingEnv(splitShellWords(pipes[0])));
      const last = summarizeKnownExec(trimLeadingEnv(splitShellWords(pipes.at(-1))));
      return `${first} -> ${last}${pipes.length > 2 ? ` (+${pipes.length - 2} steps)` : ""}`;
    }
    return summarizeKnownExec(trimLeadingEnv(splitShellWords(stage)));
  });
  return { text: summaries.join(" → "), chdirPath, allGeneric: summaries.every(isGenericSummary) };
}

function resolveExecDetail(args: unknown): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const record = args as Record<string, unknown>;
  const raw = typeof record.command === "string" ? record.command.trim() : undefined;
  if (!raw) return undefined;
  const unwrapped = unwrapShellWrapper(raw);
  const result = summarizeExecCommand(unwrapped) ?? summarizeExecCommand(raw);
  const summary = result?.text || "run command";
  const cwdRaw = typeof record.workdir === "string" ? record.workdir : typeof record.cwd === "string" ? record.cwd : undefined;
  const cwd = cwdRaw?.trim() || result?.chdirPath || undefined;
  const oneLine = unwrapped.replace(/\s*\n\s*/g, " ").replace(/\s{2,}/g, " ").trim();
  const compact = oneLine.length <= 120 ? oneLine : `${oneLine.slice(0, 119)}…`;
  if (result?.allGeneric !== false && isGenericSummary(summary)) return cwd ? `${compact} (in ${cwd})` : compact;
  const displaySummary = cwd ? `${summary} (in ${cwd})` : summary;
  return compact && compact !== displaySummary && compact !== summary ? `${displaySummary} · \`${compact}\`` : displaySummary;
}

function defaultTitle(name: string): string {
  const cleaned = name.replace(/_/g, " ").trim();
  if (!cleaned) return "Tool";
  return cleaned
    .split(/\s+/)
    .map((part) => (part.length <= 2 && part.toUpperCase() === part ? part : `${part.at(0)?.toUpperCase() ?? ""}${part.slice(1)}`))
    .join(" ");
}

export function resolveToolDisplay(params: { name?: string; args?: unknown; meta?: string }): ToolDisplay {
  const name = (params.name ?? "tool").trim();
  const key = normalizeLowercaseStringOrEmpty(name);
  const title = defaultTitle(name);
  const rec = params.args && typeof params.args === "object" && !Array.isArray(params.args) ? (params.args as Record<string, unknown>) : undefined;
  const action = rec ? normalizeOptionalString(rec.action) : undefined;
  const verb = normalizeOptionalString(action ?? key.replace(/[_.]/g, " "))?.replace(/_/g, " ");
  let detail =
    key === "exec"
      ? resolveExecDetail(params.args)
      : key === "read" || key === "write" || key === "edit" || key === "attach"
        ? normalizeOptionalString(rec?.path ?? rec?.file_path)
        : key === "web_search"
          ? normalizeOptionalString(rec?.query)
          : key === "web_fetch"
            ? normalizeOptionalString(rec?.url)
            : undefined;
  detail ??= params.meta;
  if (detail) {
    detail = detail.replace(/^(?:\/(?:home|[Uu]sers)\/[^/]+|[A-Za-z]:\\[Uu]sers\\[^\\]+)(\/|\\|$)/, "~$1");
  }
  return { name, icon: "puzzle", title, label: title, verb, detail };
}

export function formatToolDetail(display: ToolDisplay): string | undefined {
  const detail = display.detail;
  if (!detail) return undefined;
  const normalized = detail.includes(" · ")
    ? detail.split(" · ").map((part) => part.trim()).filter(Boolean).join(", ")
    : detail;
  return normalized ? `with ${normalized}` : undefined;
}
