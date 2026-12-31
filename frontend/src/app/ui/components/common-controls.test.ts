import { afterEach, expect, it, vi } from 'vitest';
import { html, render } from 'lit';
import type { AppBadge } from './app-badge.js';
import type { AppConfirmDialog } from './app-confirm-dialog.js';
import { renderConfirmDialog } from './app-confirm-dialog.js';
import type { AppSelect } from './app-select.js';
import type { AppTabs } from './app-tabs.js';
import { renderAppTabs } from './app-tabs.js';
import type { AppToggle } from './app-toggle.js';
import type { StatCard } from '../../../components/stat-card.js';
import './app-badge.js';
import './app-confirm-dialog.js';
import './app-select.js';
import './app-tabs.js';
import './app-toggle.js';
import '../../../components/stat-card.js';

afterEach(() => document.body.replaceChildren());

it('#445 keeps string attributes as text and template properties as markup', async () => {
  const root = document.createElement('div'); document.body.append(root);
  render(html`<stat-card hint="已存快照 &lt;表&gt;"></stat-card><stat-card .hint=${html`<span>正常 <b>2</b></span>`}></stat-card>`, root);
  const [text, template] = [...root.querySelectorAll<StatCard>('stat-card')];
  await Promise.all([text.updateComplete, template.updateComplete]);
  expect(text.hint).toBe('已存快照 <表>');
  expect(text.shadowRoot!.querySelector('[part=hint]')!.textContent).toBe('已存快照 <表>');
  expect(text.shadowRoot!.querySelector('[part=hint]')!.children).toHaveLength(0);
  expect(template.shadowRoot!.querySelector('b')!.textContent).toBe('2');
});

it('#646 exposes the default and property-bound variant to existing CSS', async () => {
  const badge = document.createElement('app-badge') as AppBadge;
  document.body.append(badge); await badge.updateComplete;
  expect(badge.getAttribute('variant')).toBe('muted');
  expect(badge.getAttribute('size')).toBe('md');
  expect(badge.hasAttribute('no-dot')).toBe(false);
  for (const variant of ['ok', 'danger', 'warn', 'info', 'muted', 'neutral', 'accent'] as const) {
    badge.variant = variant; await badge.updateComplete;
    expect(badge.getAttribute('variant')).toBe(variant);
  }
  badge.size = 'sm';
  badge.noDot = true;
  await badge.updateComplete;
  expect(badge.getAttribute('size')).toBe('sm');
  expect(badge.hasAttribute('no-dot')).toBe(true);
});

it('renderConfirmDialog and app-confirm-dialog handle open, danger, error, busy guard, and events', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const onConfirm = vi.fn();
  const onCancel = vi.fn();

  // Closed state renders no app-dialog
  render(renderConfirmDialog({ open: false, title: '删除对象', message: '不可撤销', onConfirm, onCancel }), root);
  expect(root.querySelector('app-dialog')).toBeNull();

  // Open danger state renders synchronously with data-action and error banner
  render(renderConfirmDialog({
    open: true,
    title: '删除对象',
    message: '确认删除吗？',
    error: '存在关联引用',
    variant: 'danger',
    confirmLabel: '确认删除',
    confirmAction: 'confirm-delete-item',
    onConfirm,
    onCancel,
  }), root);
  const dialog = root.querySelector<HTMLElement & { open: boolean; closable: boolean }>('app-dialog')!;
  expect(dialog.open).toBe(true);
  expect(dialog.closable).toBe(true);
  expect(root.querySelector('[role="alert"]')?.textContent).toContain('存在关联引用');
  const confirmBtn = root.querySelector<HTMLButtonElement>('[data-action="confirm-delete-item"]')!;
  expect(confirmBtn.className).toContain('btn-danger');
  confirmBtn.click();
  expect(onConfirm).toHaveBeenCalledTimes(1);
  [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '取消')!.click();
  expect(onCancel).toHaveBeenCalledTimes(1);

  // Busy state locks buttons and shows busyLabel
  render(renderConfirmDialog({
    open: true,
    title: '删除对象',
    busy: true,
    busyLabel: '删除中…',
    confirmAction: 'confirm-delete-item',
    onConfirm,
    onCancel,
  }), root);
  expect(dialog.closable).toBe(false);
  const busyBtn = root.querySelector<HTMLButtonElement>('[data-action="confirm-delete-item"]')!;
  expect(busyBtn.disabled).toBe(true);
  expect(busyBtn.textContent?.trim()).toBe('删除中…');
  busyBtn.click();
  dialog.dispatchEvent(new CustomEvent('app-dialog-close', { bubbles: true, composed: true }));
  expect(onConfirm).toHaveBeenCalledTimes(1);
  expect(onCancel).toHaveBeenCalledTimes(1);

  // Web Component wrapper dispatches app-confirm / app-cancel
  const el = document.createElement('app-confirm-dialog') as AppConfirmDialog;
  el.open = true;
  el.title = '确认操作';
  el.confirmLabel = '继续';
  const confirmed = vi.fn();
  const cancelled = vi.fn();
  el.addEventListener('app-confirm', confirmed);
  el.addEventListener('app-cancel', cancelled);
  document.body.append(el);
  await el.updateComplete;
  [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '继续')!.click();
  expect(confirmed).toHaveBeenCalledTimes(1);
  [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '取消')!.click();
  expect(cancelled).toHaveBeenCalledTimes(1);
  expect(el.open).toBe(false);
});

it('#715 label and slider each emit once; disabled property blocks synthetic activation too', async () => {
  const toggle = document.createElement('app-toggle') as AppToggle;
  toggle.textContent = '启用'; document.body.append(toggle); await toggle.updateComplete;
  const change = vi.fn(); toggle.addEventListener('change', change);
  toggle.shadowRoot!.querySelector<HTMLElement>('.label')!.click(); await toggle.updateComplete;
  expect(toggle.checked).toBe(true); expect(change).toHaveBeenCalledTimes(1);
  expect(change.mock.calls[0][0].detail).toBe(true);
  toggle.shadowRoot!.querySelector('button')!.click(); await toggle.updateComplete;
  expect(toggle.checked).toBe(false); expect(change).toHaveBeenCalledTimes(2);
  toggle.disabled = true; await toggle.updateComplete;
  toggle.shadowRoot!.querySelector<HTMLElement>('.label')!.click();
  toggle.shadowRoot!.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  expect(toggle.checked).toBe(false); expect(change).toHaveBeenCalledTimes(2);
});

it('app-select opens popover listbox, supports keyboard navigation, search filter, and blocks disabled options', async () => {
  const select = document.createElement('app-select') as AppSelect;
  select.accessibleLabel = '选择模型';
  select.searchable = true;
  select.value = 'flash';
  select.options = [
    { value: 'flash', label: 'DeepSeek Flash', badge: '默认' },
    { value: 'pro', label: 'DeepSeek Pro', description: '高推理能力' },
    { value: 'legacy', label: 'Legacy Model', disabled: true },
  ];
  document.body.append(select);
  await select.updateComplete;

  expect(select.options[0].text).toBe('DeepSeek Flash');
  const change = vi.fn();
  select.addEventListener('change', change);

  const trigger = select.shadowRoot!.querySelector<HTMLButtonElement>('.trigger')!;
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  trigger.click();
  await select.updateComplete;
  expect(trigger.getAttribute('aria-expanded')).toBe('true');

  // Disabled option cannot be selected
  const options = [...select.shadowRoot!.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  options[2].click();
  await select.updateComplete;
  expect(select.value).toBe('flash');
  expect(change).not.toHaveBeenCalled();

  // Search narrows visible options and Enter commits highlighted option
  const search = select.shadowRoot!.querySelector<HTMLInputElement>('.search-input')!;
  search.value = 'Pro';
  search.dispatchEvent(new Event('input'));
  await select.updateComplete;
  expect(select.shadowRoot!.querySelectorAll('[role="option"]')).toHaveLength(1);
  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await select.updateComplete;
  expect(select.value).toBe('pro');
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(change).toHaveBeenCalledTimes(1);
  expect(change.mock.calls[0][0].detail).toBe('pro');
});

it('renderAppTabs and app-tabs handle selection, Tab accessibility, badges, and keyboard navigation skipping disabled tabs', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const onSelect = vi.fn();

  render(renderAppTabs({
    tabs: [
      { id: 'one', label: '概览' },
      { id: 'two', label: '禁用项', disabled: true },
      { id: 'three', label: '记录', badge: 3 },
    ],
    active: 'one',
    ariaLabel: '示例页签',
    onSelect,
  }), root);

  const tabs = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
  expect(tabs.every((t) => !t.hasAttribute('tabindex'))).toBe(true);
  expect(tabs[2].querySelector('.tab-badge')?.textContent).toBe('3');

  // ArrowRight skips disabled middle tab and activates third tab
  tabs[0].focus();
  tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  expect(document.activeElement).toBe(tabs[2]);
  expect(onSelect).toHaveBeenLastCalledWith('three');

  // Clicking disabled tab or already-active tab does nothing
  tabs[1].click();
  tabs[0].click();
  expect(onSelect).toHaveBeenCalledTimes(1);

  // Home / End move across enabled tabs
  tabs[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  expect(document.activeElement).toBe(tabs[0]);
  tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  expect(document.activeElement).toBe(tabs[2]);

  // Web Component wrapper emits app-tab-change
  const el = document.createElement('app-tabs') as AppTabs;
  el.tabs = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }];
  el.active = 'a';
  const changed = vi.fn();
  el.addEventListener('app-tab-change', changed);
  document.body.append(el);
  await el.updateComplete;
  el.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1].click();
  expect(changed).toHaveBeenCalledTimes(1);
  expect(changed.mock.calls[0][0].detail).toBe('b');
});
