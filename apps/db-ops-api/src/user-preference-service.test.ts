import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  execute: vi.fn(), getPool: vi.fn(), getConnection: vi.fn(),
  txExec: vi.fn(), beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), destroy: vi.fn(),
}));

vi.mock('./db-connection.js', () => ({ dbConnection: { getPool: m.getPool } }));

import { DEFAULT_PREFERENCES, userPreferenceService } from './user-preference-service.js';

describe('user preference persistence (#626/#627)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    m.getPool.mockReturnValue({ execute: m.execute, getConnection: m.getConnection });
    m.getConnection.mockResolvedValue({ execute: m.txExec, beginTransaction: m.beginTransaction, commit: m.commit, rollback: m.rollback, release: m.release, destroy: m.destroy });
    m.txExec.mockImplementation(async (sql: string) => sql.startsWith('SELECT') ? [[{ preferences: DEFAULT_PREFERENCES }], []] : [{ affectedRows: 1 }, []]);
  });
  afterEach(() => vi.restoreAllMocks());

  const saved = () => JSON.parse(m.txExec.mock.calls.find(([sql]) => sql.startsWith('UPDATE'))![1][0]);

  it('reads defaults, missing rows, and partial records without synthesizing defaults', async () => {
    expect(DEFAULT_PREFERENCES.accentColor).toBe('#265f99');
    m.execute.mockResolvedValueOnce([[], undefined]).mockResolvedValueOnce([[{ preferences: '{"themeMode":"dark"}' }], undefined]);
    await expect(userPreferenceService.getPreferences(7)).resolves.toBeNull();
    await expect(userPreferenceService.getPreferences(7)).resolves.toEqual({ themeMode: 'dark' });
  });

  it('persists defaults on first save and preserves saved fields, empty arrays, and button palettes', async () => {
    await expect(userPreferenceService.savePreferences(7, { locale: 'zh-CN' })).resolves.toEqual({ success: true });
    expect(saved()).toEqual({ ...DEFAULT_PREFERENCES, locale: 'zh-CN' });
    expect(m.commit).toHaveBeenCalledOnce();
    expect(m.release).toHaveBeenCalledOnce();
    expect(m.execute).not.toHaveBeenCalled();

    m.txExec.mockReset().mockResolvedValueOnce([{}, []]).mockResolvedValueOnce([[{
      preferences: JSON.stringify({ themeMode: 'dark', visibleTabs: [], visibleTabsConfigured: true, navWidth: 300 }),
    }], []]).mockResolvedValueOnce([{}, []]);
    await expect(userPreferenceService.savePreferences(7, { accentColor: '#14b8a6', btnPalette: { primaryBg: '#14b8a6' } })).resolves.toEqual({ success: true });
    expect(saved()).toMatchObject({ themeMode: 'dark', visibleTabs: [], visibleTabsConfigured: true, navWidth: 300, accentColor: '#14b8a6', btnPalette: { primaryBg: '#14b8a6' } });
  });

  it('persists floating assistant skin and position preferences with defaults', async () => {
    expect(DEFAULT_PREFERENCES.floatingAssistantSkin).toBe('squircle5');
    expect(DEFAULT_PREFERENCES.floatingAssistantPosition).toBeNull();
    await expect(
      userPreferenceService.savePreferences(7, {
        floatingAssistantSkin: 'dial',
        floatingAssistantPosition: { x: 1200, y: 740 },
      }),
    ).resolves.toEqual({ success: true });
    expect(saved()).toMatchObject({
      floatingAssistantSkin: 'dial',
      floatingAssistantPosition: { x: 1200, y: 740 },
    });
  });

  it('#626 fails closed on read failure, missing locked row, and update failure', async () => {
    m.txExec.mockResolvedValueOnce([{}, []]).mockRejectedValueOnce(new Error('SELECT unavailable'));
    await expect(userPreferenceService.savePreferences(7, { locale: 'zh-CN' })).resolves.toEqual({ success: false, error: 'SELECT unavailable' });
    expect(m.txExec).toHaveBeenCalledTimes(2);
    expect(m.rollback).toHaveBeenCalledOnce();
    expect(m.commit).not.toHaveBeenCalled();
    expect(m.release).toHaveBeenCalledOnce();

    m.txExec.mockReset().mockResolvedValueOnce([{}, []]).mockResolvedValueOnce([[], []]);
    expect((await userPreferenceService.savePreferences(7, {})).success).toBe(false);
    expect(m.rollback).toHaveBeenCalledTimes(2);

    m.txExec.mockReset().mockResolvedValueOnce([{}, []]).mockResolvedValueOnce([[{ preferences: {} }], []]).mockRejectedValueOnce(new Error('UPDATE failed'));
    expect((await userPreferenceService.savePreferences(7, {})).success).toBe(false);
    expect(m.rollback).toHaveBeenCalledTimes(3);
    expect(m.commit).not.toHaveBeenCalled();
  });

  it.each(['{broken', 'null', '[]', '42', '"string"', null, []])('#626 rejects corrupt non-object data %j', async preferences => {
    m.txExec.mockResolvedValueOnce([{}, []]).mockResolvedValueOnce([[{ preferences }], []]);
    await expect(userPreferenceService.savePreferences(7, { locale: 'zh-CN' })).resolves.toEqual({ success: false, error: '用户偏好数据损坏：必须是 JSON 对象' });
    expect(m.txExec).toHaveBeenCalledTimes(2);
    expect(m.rollback).toHaveBeenCalledOnce();
    expect(m.commit).not.toHaveBeenCalled();
  });

  it.each(['beginTransaction', 'commit'] as const)('reports %s failure without retrying', async stage => {
    m[stage].mockRejectedValueOnce(new Error(stage));
    await expect(userPreferenceService.savePreferences(7, {})).resolves.toEqual({ success: false, error: stage });
    expect(m.getConnection).toHaveBeenCalledOnce();
    expect(m.rollback).toHaveBeenCalledOnce();
    expect(m.release).toHaveBeenCalledOnce();
  });

  it('destroys connection on rollback failure and handles missing pool/connection', async () => {
    m.txExec.mockRejectedValueOnce(new Error('original failure'));
    m.rollback.mockRejectedValueOnce(new Error('rollback failure'));
    await expect(userPreferenceService.savePreferences(7, {})).resolves.toEqual({ success: false, error: 'original failure' });
    expect(m.destroy).toHaveBeenCalledOnce();
    expect(m.release).not.toHaveBeenCalled();

    m.getPool.mockReturnValueOnce(null);
    expect((await userPreferenceService.savePreferences(7, {})).success).toBe(false);
    m.getConnection.mockRejectedValueOnce(new Error('pool exhausted'));
    expect((await userPreferenceService.savePreferences(7, {})).success).toBe(false);
    expect(m.release).not.toHaveBeenCalled();
  });

  it('#627 retries deadlock after rollback, bounds to three attempts, and stops on rollback failure', async () => {
    const deadlock = Object.assign(new Error('deadlock'), { code: 'ER_LOCK_DEADLOCK' });
    m.txExec.mockRejectedValueOnce(deadlock);
    expect(await userPreferenceService.savePreferences(7, { navWidth: 400 })).toEqual({ success: true });
    expect(saved().navWidth).toBe(400);
    expect(m.rollback).toHaveBeenCalledOnce();
    expect(m.getConnection).toHaveBeenCalledTimes(2);
    expect(m.release).toHaveBeenCalledTimes(2);

    m.getConnection.mockClear(); m.rollback.mockClear(); m.release.mockClear();
    m.txExec.mockRejectedValue(deadlock);
    expect((await userPreferenceService.savePreferences(7, {})).success).toBe(false);
    expect(m.getConnection).toHaveBeenCalledTimes(3);
    expect(m.rollback).toHaveBeenCalledTimes(3);
    expect(m.release).toHaveBeenCalledTimes(3);

    m.getConnection.mockClear();
    m.rollback.mockRejectedValueOnce(new Error('rollback failed'));
    expect((await userPreferenceService.savePreferences(7, {})).success).toBe(false);
    expect(m.getConnection).toHaveBeenCalledOnce();
    expect(m.destroy).toHaveBeenCalledOnce();
  });
});
