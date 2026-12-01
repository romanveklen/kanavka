// Диалоги вместо системных confirm/prompt: крупные кнопки, русский текст, работают одинаково на всех телефонах.
import { $, esc } from './dom.js';

interface Opts { ok?: string; cancel?: string; danger?: boolean; value?: string; placeholder?: string; inputmode?: string; required?: boolean; note?: string }

function open(message: string, o: Opts, withInput: boolean): Promise<string | null> {
  return new Promise(resolve => {
    const back = document.createElement('div');
    back.className = 'dlg-back';
    back.innerHTML = `<form class="dlg" role="dialog" aria-modal="true" aria-label="${esc(message)}">
      <p class="dlg-text">${esc(message)}</p>
      ${o.note ? `<p class="muted small">${esc(o.note)}</p>` : ''}
      ${withInput ? `<input class="input" name="v" value="${esc(o.value ?? '')}" placeholder="${esc(o.placeholder ?? '')}" ${o.inputmode ? `inputmode="${esc(o.inputmode)}"` : ''} autocomplete="off">` : ''}
      <div class="row"><button class="btn ${o.danger ? 'danger' : 'primary'} grow" type="submit">${esc(o.ok || 'Да')}</button>
        <button class="btn" type="button" data-cancel>${esc(o.cancel || 'Отмена')}</button></div>
    </form>`;
    const prevFocus = document.activeElement as HTMLElement | null;
    document.body.append(back);
    const form = back.querySelector('form')!;
    const input = back.querySelector('input');
    const done = (v: string | null) => { back.remove(); document.removeEventListener('keydown', key); prevFocus?.focus?.(); resolve(v); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') done(null); };
    document.addEventListener('keydown', key);
    form.addEventListener('submit', e => {
      e.preventDefault();
      const v = input ? input.value.trim() : 'ok';
      if (input && o.required && !v) { input.focus(); return; }
      done(v);
    });
    back.querySelector('[data-cancel]')!.addEventListener('click', () => done(null));
    back.addEventListener('click', e => { if (e.target === back) done(null); });
    (input || (form.querySelector('button[type=submit]') as HTMLElement)).focus();
    if (input) input.select();
  });
}

export const confirmDialog = async (message: string, o: Opts = {}) => (await open(message, o, false)) !== null;
export const promptDialog = (message: string, o: Opts = {}) => open(message, o, true);
export const closeDialogs = () => document.querySelectorAll('.dlg-back').forEach(x => x.remove());
export { $ };
