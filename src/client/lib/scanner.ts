// Сканер: камера (встроенный BarcodeDetector на Android, ZXing на iPhone) и поле для ручного ввода/USB-сканера.
import { $, html, type Raw } from './dom.js';

declare const __ZXING_URL__: string;
type ZX = any;

let zxingLoading: Promise<ZX | null> | null = null;
function loadZxing(): Promise<ZX | null> {
  const w = window as unknown as { ZXing?: ZX };
  if (w.ZXing) return Promise.resolve(w.ZXing);
  if (!zxingLoading) {
    zxingLoading = new Promise(resolve => {
      const s = document.createElement('script');
      s.src = __ZXING_URL__;
      s.onload = () => resolve(w.ZXing || null);
      s.onerror = () => { zxingLoading = null; resolve(null); };
      document.head.append(s);
    });
  }
  return zxingLoading;
}

/** Запустить камеру в блоке wrap; возвращает функцию остановки. Повтор того же кода в течение 2 с игнорируется. */
export function startScanner(wrap: HTMLElement, onCode: (code: string) => void): () => void {
  wrap.innerHTML = '<video playsinline muted></video><div class="aim"></div><div class="msg hidden"></div>';
  const video = $('video', wrap) as HTMLVideoElement, msg = $('.msg', wrap)!;
  let stopped = false, stream: MediaStream | null = null, reader: any = null, timer: ReturnType<typeof setTimeout> | undefined;
  let last = { code: '', t: 0 };
  const show = (text: string) => { msg.textContent = text; msg.classList.remove('hidden'); };
  const hit = (text: string) => {
    const code = String(text || '').trim();
    if (!code) return;
    const now = Date.now();
    if (code === last.code && now - last.t < 2000) return;
    last = { code, t: now };
    wrap.classList.add('flash'); setTimeout(() => wrap.classList.remove('flash'), 250);
    onCode(code);
  };
  (async () => {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      return show('Камера работает только по HTTPS. Введите код вручную или подключите USB-сканер.');
    }
    try {
      let formats: string[] = [];
      const BD = (window as unknown as { BarcodeDetector?: any }).BarcodeDetector;
      if (BD) formats = await BD.getSupportedFormats().catch(() => []);
      if (BD && formats.includes('code_128')) {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
        if (stopped) { stream.getTracks().forEach(t => t.stop()); return; }
        video.srcObject = stream; await video.play();
        const want = ['code_128', 'ean_13', 'ean_8', 'upc_a', 'upc_e'];
        const det = new BD({ formats: want.filter(x => formats.includes(x)) });
        const loop = async () => {
          if (stopped) return;
          try { const r = await det.detect(video); if (r[0]) hit(r[0].rawValue); } catch { /* кадр не готов */ }
          timer = setTimeout(loop, 150);
        };
        loop();
      } else {
        const Z = await loadZxing();
        if (stopped) return;
        if (!Z) return show('Не загрузилась библиотека сканера. Проверьте связь и обновите страницу.');
        // Только нужные форматы: Code 128 — наши наклейки, EAN/UPC — заводские штрихкоды конвертов.
        // TRY_HARDER не включаем: с ним ZXing 0.21 не распознаёт кадры видео (AUDIT.md, К-4).
        const hints = new Map();
        hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [Z.BarcodeFormat.CODE_128, Z.BarcodeFormat.EAN_13, Z.BarcodeFormat.EAN_8, Z.BarcodeFormat.UPC_A, Z.BarcodeFormat.UPC_E]);
        reader = new Z.BrowserMultiFormatReader(hints, 150);
        await reader.decodeFromConstraints({ video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } } }, video,
          (res: any) => { if (res && !stopped) hit(res.getText()); });
        if (stopped) reader.reset();
      }
    } catch (e) {
      show((e as Error)?.name === 'NotAllowedError'
        ? 'Нет доступа к камере. Разрешите его в настройках браузера для этого сайта.'
        : 'Камера недоступна. Введите код вручную или подключите USB-сканер.');
    }
  })();
  return () => {
    stopped = true; clearTimeout(timer);
    try { reader?.reset(); } catch { /* ignore */ }
    stream?.getTracks().forEach(t => t.stop());
    const so = video.srcObject as MediaStream | null;
    if (so) { so.getTracks?.().forEach(t => t.stop()); video.srcObject = null; }
  };
}

/** Поле для ручного ввода и USB-сканера (сканер «печатает» код и нажимает Enter).
 *  Двойное срабатывание сканера (тот же код быстрее чем за секунду) гасится. */
export function codeInput(onCode: (code: string) => void, placeholder = 'Код с наклейки, например KN000123', btn = 'Найти'): Raw {
  const id = 'ci' + Math.random().toString(36).slice(2, 7);
  let last = { v: '', t: 0 };
  setTimeout(() => {
    const form = document.getElementById(id) as HTMLFormElement | null;
    if (!form) return;
    const input = form.querySelector('input')!;
    if (matchMedia('(pointer: fine)').matches) input.focus();
    form.addEventListener('submit', e => {
      e.preventDefault();
      const v = input.value.trim();
      input.value = '';
      if (!v) return;
      const now = Date.now();
      if (v === last.v && now - last.t < 1000) return;
      last = { v, t: now };
      onCode(v);
    });
  });
  return html`<form id="${id}" class="row code-in"><input class="input grow" name="code" autocomplete="off" autocapitalize="characters" enterkeyhint="go" placeholder="${placeholder}" aria-label="Код пластинки"><button class="btn" type="submit">${btn}</button></form>`;
}
