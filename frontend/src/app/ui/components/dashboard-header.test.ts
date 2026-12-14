import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../../i18n/index.ts';
import { DashboardHeader } from './dashboard-header.ts';

async function mount() {
  const header = new DashboardHeader();
  header.tab = 'investigations';
  document.body.append(header);
  await header.updateComplete;
  return header;
}
const label = (header: DashboardHeader) =>
  header.querySelector('.dashboard-header__breadcrumb-current')?.textContent;

beforeEach(async () => { await i18n.setLocale('zh-CN'); });
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('dashboard breadcrumb Chinese localization', () => {
  it('renders Chinese breadcrumb label and retains it across remount', async () => {
    const header = await mount();
    expect(header.tab).toBe('investigations');
    expect(label(header)).toBe('AI 工作台');
    header.remove();
    const restored = await mount();
    expect(label(restored)).toBe('AI 工作台');
  });

  it('unsubscribes cleanly on disconnect and reconnects without changing navigation', async () => {
    const header = await mount();
    header.remove();
    document.body.append(header);
    await header.updateComplete;
    expect(header.tab).toBe('investigations');
    expect(label(header)).toBe('AI 工作台');
  });
});
