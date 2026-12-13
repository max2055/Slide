import { describe, expect, it } from 'vitest';
import { zh_CN } from './zh-CN.ts';

describe('login labels', () => {
  it('provides Chinese username and password labels', () => {
    const zhLogin = zh_CN.login as Record<string, unknown>;
    expect(zhLogin.username).toBe('用户名');
    expect(zhLogin.password).toBe('密码');
  });
});
