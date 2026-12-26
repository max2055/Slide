import { afterEach, describe, expect, it } from 'vitest';
import { cleanupMounted } from '../../../testing/test-harness.ts';
import type { AppFormField } from './app-form-field.js';
import './app-form-field.js';

const settle = async (f: AppFormField) => { await f.updateComplete; await new Promise((r) => setTimeout(r, 0)); };
async function mount(markup = '<input>') {
  const field = document.createElement('app-form-field') as AppFormField;
  field.label = '用户名'; field.innerHTML = markup; document.body.append(field);
  await settle(field); return field;
}
afterEach(() => { cleanupMounted(); document.body.replaceChildren(); });

describe('app-form-field associations across its slot', () => {
  it('creates native labels without overwriting IDs, isolates same-name fields, and updates translated labels', async () => {
    const existing = await mount('<input id="existing">'), exInput = existing.querySelector('input')!;
    expect([exInput.id, exInput.labels?.[0]?.textContent]).toEqual(['existing', '用户名']);
    existing.shadowRoot!.querySelector('label')!.click(); expect(document.activeElement).toBe(exInput);

    const first = await mount(), second = await mount();
    const a = first.querySelector('input')!, b = second.querySelector('input')!;
    expect(a.id).not.toBe(b.id);
    first.label = 'Username'; await settle(first);
    expect([a.labels?.[0]?.textContent, b.labels?.[0]?.textContent]).toEqual(['Username', '用户名']);
    second.shadowRoot!.querySelector('label')!.click(); expect(document.activeElement).toBe(b);
  });

  it('associates hint/error text in the same tree and preserves caller descriptions/invalid state', async () => {
    const field = await mount('<span id="external">外部说明</span><input aria-describedby="external" aria-invalid="grammar">');
    const input = field.querySelector('input')!;
    const desc = () => input.getAttribute('aria-describedby')!.split(/\s+/).map((id) => document.getElementById(id)?.textContent).join(' ');
    field.hint = '请输入姓名'; await settle(field); expect(desc()).toBe('外部说明 请输入姓名');
    field.error = '姓名不能为空'; await settle(field); expect([input.getAttribute('aria-invalid'), desc()]).toEqual(['true', '外部说明 姓名不能为空']);
    field.error = ''; await settle(field); expect([input.getAttribute('aria-invalid'), desc()]).toEqual(['grammar', '外部说明 请输入姓名']);
    field.hint = ''; await settle(field); expect(input.getAttribute('aria-describedby')).toBe('external');
  });

  it('handles late/replaced controls, explicit caller labels, hidden inputs, and nested fields', async () => {
    const field = await mount('<div></div>'); field.error = '格式错误'; await settle(field);
    const old = document.createElement('input'); field.querySelector('div')!.append(old); await settle(field);
    expect(old.getAttribute('aria-invalid')).toBe('true');
    const next = document.createElement('textarea'); old.replaceWith(next); await settle(field);
    expect([old.hasAttribute('aria-invalid'), old.hasAttribute('aria-describedby'), next.getAttribute('aria-invalid'), next.labels?.[0]?.textContent]).toEqual([false, false, 'true', '用户名']);

    const explicit = await mount('<label for="caller">已有标签</label><input id="caller" aria-label="已有名称">');
    const exIn = explicit.querySelector('input')!;
    expect([exIn.getAttribute('aria-label'), exIn.labels?.[0]?.textContent]).toEqual(['已有名称', '已有标签']);
    explicit.remove(); await settle(explicit); expect(exIn.hasAttribute('aria-describedby')).toBe(false);

    const nested = await mount('<input type="hidden"><app-form-field label="子字段"><input></app-form-field><select><option>全部</option></select>');
    expect([nested.querySelector('select')!.labels?.[0]?.textContent, nested.querySelector('input[type=hidden]')!.id, nested.querySelector('app-form-field')!.querySelector('input')!.labels?.[0]?.textContent])
      .toEqual(['用户名', '', '子字段']);
  });
});
