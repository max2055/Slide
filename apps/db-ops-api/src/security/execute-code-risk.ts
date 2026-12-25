export type ExecuteCodeRiskLevel = 'low' | 'medium' | 'high';
export type ExecuteCodeApprovalScope = 'none' | 'once' | 'window' | 'session';
export interface ExecuteCodeRisk { level: ExecuteCodeRiskLevel; scope: ExecuteCodeApprovalScope; requiresApproval: boolean; }

const READ_ONLY_SHELL_COMMANDS = new Set(['pwd', 'ls', 'cat', 'head', 'tail', 'grep', 'wc', 'du', 'stat']);
const HIGH_RISK_PATTERNS = [
  /\b(?:nmap|nc|netcat|curl|wget|ssh|scp|telnet|ftp)\b/i,
  /\b(?:rm|rmdir|mkfs|dd|chmod|chown|sudo|su|kill|shutdown|reboot|mount|umount|docker|podman)\b/i,
  /(?:;|&&|\|\||\||\$\(|`)/,
  /\b(?:subprocess|child_process|os\.system|os\.popen|process\.exec|execFile|spawn)\b/i,
  /\b(?:eval|Function)\s*\(/i,
  /\b(?:fetch|XMLHttpRequest|https?\.request|net\.connect)\b/i,
  /\b(?:unlink|rmtree|writeFile|appendFile|chmod|chown)\b/i,
];
const NETWORK_PATTERNS = [
  /\b(?:nmap|nc|netcat|curl|wget|ssh|scp|telnet|ftp)\b/i,
  /\b(?:fetch|XMLHttpRequest|https?\.request|net\.connect|socket|requests?\.|urllib|http\.client|paramiko|dns\.|tls\.)\b/i,
];

export function executeCodeRequiresNetwork(input: { runtime: string; code: string }): boolean {
  return NETWORK_PATTERNS.some(p => p.test(`${input.runtime}\n${input.code}`));
}

function classifyShell(code: string): ExecuteCodeRiskLevel {
  const source = code.trim();
  if (HIGH_RISK_PATTERNS.some(p => p.test(source))) return 'high';
  const command = source.match(/^([a-z][a-z0-9_-]*)(?:[ \t]+[a-zA-Z0-9_./:=,@%+-]+)*[ \t]*$/)?.[1];
  const hasUnsafePath = source.split(/[\s=:,]+/).some(arg =>
    arg.startsWith('/') || arg.startsWith('~/') || arg.split('/').includes('..') || (arg.startsWith('-') && (arg.includes('/') || arg.includes('..'))));
  return command && READ_ONLY_SHELL_COMMANDS.has(command) && !hasUnsafePath ? 'low' : 'medium';
}

export function classifyExecuteCodeRisk(input: { runtime: string; code: string; files?: unknown[] }): ExecuteCodeRisk {
  const runtime = input.runtime.toLowerCase(), code = input.code.trim();
  let level: ExecuteCodeRiskLevel = runtime === 'shell' ? classifyShell(code)
    : runtime === 'python' || runtime === 'node' ? (HIGH_RISK_PATTERNS.some(p => p.test(code)) ? 'high' : 'medium') : 'high';
  if (level === 'low' && (input.files?.length ?? 0) > 0) level = 'medium';
  return level === 'low' ? { level, scope: 'none', requiresApproval: false } : { level, scope: level === 'high' ? 'once' : 'window', requiresApproval: true };
}
