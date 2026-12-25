import { describe, expect, it } from 'vitest';
import { classifyExecuteCodeRisk, executeCodeRequiresNetwork } from './execute-code-risk.js';

const LOW = { level: 'low', scope: 'none', requiresApproval: false };
const MEDIUM = { level: 'medium', scope: 'window', requiresApproval: true };
const HIGH = { level: 'high', scope: 'once', requiresApproval: true };

describe('execute_code risk policy', () => {
  it.each([
    'cat ./../etc/passwd', 'cat foo/../etc/passwd', 'ls ./../', 'head ./../../etc/passwd', 'cat foo/../../etc/passwd',
    'ls ./..', 'stat foo/..', 'du -s foo//..//../etc', 'cat ../etc/passwd', 'cat /etc/passwd', 'cat ~/report.txt',
    'grep -f=./../pattern report.txt', 'ls --ignore=/etc/passwd', 'grep -f../etc/passwd report.txt',
    'grep -f/etc/passwd report.txt', 'grep -f.. report.txt', 'grep --file=../etc/passwd report.txt',
  ])('requires approval for unproven workspace paths: %j', code => {
    expect(classifyExecuteCodeRisk({ runtime: 'shell', code })).toEqual(MEDIUM);
  });

  it.each([
    'pwd', 'ls ./', 'cat ./report.txt', 'cat foo/report.txt', 'cat foo/.../report.txt', 'cat report..txt',
    'ls -la', 'cat report.txt', 'head -n 5 report.txt', 'tail -n 5 report.txt', 'grep error report.txt',
    'wc -l report.txt', 'du -s data', 'stat report.txt', '  pwd\n',
  ])('allows simple read-only workspace commands: %j', code => {
    expect(classifyExecuteCodeRisk({ runtime: 'shell', code })).toEqual(LOW);
  });

  it.each([
    'pwd\nmv secret back', 'ls\ncp a b', 'pwd\r\nmv a b', 'pwd; mv a b', 'pwd && cp a b', 'pwd || cp a b',
    'pwd | tee output', 'pwd & cp a b', 'cat foo > bar', 'cat foo >> bar', 'ls 2> errors', 'cat foo <> bar',
    'cat <<EOF\ntext\nEOF', 'cat <(cp a b)', 'pwd $(cp a b)', 'pwd `cp a b`', 'pwd ${x:=value}', 'pwd\\\ncp a b',
    'pwd # comment\ncp a b', 'pwd(foo)', 'PWD', 'pwd\u000bcp a b', 'cat "foo"', 'find . -delete',
    'find . -fprint output', 'find . -fprintf output %p', 'find . -fls output', 'find . -exec cp a b ;',
    'find . -execdir cp a b ;', 'find . -ok cp a b ;', 'find . -unknown', 'find . -print',
  ])('requires approval for compound, writing or unproven shell source: %j', code => {
    const risk = classifyExecuteCodeRisk({ runtime: 'shell', code });
    expect(risk.requiresApproval).toBe(true); expect(risk.level).not.toBe('low'); expect(risk.scope).not.toBe('none');
  });

  it('classifies file writes, destructive/network commands, non-shell runtimes, and network APIs', () => {
    expect(classifyExecuteCodeRisk({ runtime: 'shell', code: 'pwd', files: [{ path: 'input.txt', content: 'data' }] })).toEqual(MEDIUM);
    expect(classifyExecuteCodeRisk({ runtime: 'shell', code: 'echo report > report.txt' })).toMatchObject(MEDIUM);
    expect(classifyExecuteCodeRisk({ runtime: 'shell', code: 'nmap -sV 10.0.0.0/24' })).toMatchObject(HIGH);
    expect(classifyExecuteCodeRisk({ runtime: 'python', code: 'import subprocess; subprocess.run(["rm", "-rf", "/tmp/x"])' })).toMatchObject(HIGH);
    expect(classifyExecuteCodeRisk({ runtime: 'python', code: 'print(1)' }).requiresApproval).toBe(true);
    expect(classifyExecuteCodeRisk({ runtime: 'node', code: 'console.log(1)' }).requiresApproval).toBe(true);
    expect(executeCodeRequiresNetwork({ runtime: 'shell', code: 'nmap 10.0.0.0/24' })).toBe(true);
    expect(executeCodeRequiresNetwork({ runtime: 'python', code: 'import socket' })).toBe(true);
    expect(executeCodeRequiresNetwork({ runtime: 'node', code: 'fetch("http://10.0.0.1")' })).toBe(true);
    expect(executeCodeRequiresNetwork({ runtime: 'node', code: 'console.log(1)' })).toBe(false);
  });
});
