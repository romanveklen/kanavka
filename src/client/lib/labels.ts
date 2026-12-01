// Этикетки 58×40 мм. Рисуем на canvas в разрешении принтера (8 точек на мм = 203 dpi, 12 = 300 dpi),
// чтобы штрихи штрихкода попадали ровно в точки печатающей головки.
import { $, $$ } from './dom.js';

const C128 = ('212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 '
  + '221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 '
  + '231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 '
  + '314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 '
  + '111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 '
  + '114131 311141 411131 211412 211214 211232 2331112').split(' ');

/** Code 128: буквы набором B, длинные серии цифр — компактным набором C. Возвращает ширины полос и пробелов. */
export function code128(text: string): number[] {
  const out: number[] = [];
  let set = '';
  const run = (k: number) => { let n = 0; while (/\d/.test(text[k + n] || '')) n++; return n; };
  for (let i = 0; i < text.length;) {
    let n = run(i);
    if (n >= 4) {
      if (n % 2) {
        if (set !== 'B') { out.push(set ? 100 : 104); set = 'B'; }
        out.push(text.charCodeAt(i) - 32); i++; n--;
      }
      if (set !== 'C') { out.push(set ? 99 : 105); set = 'C'; }
      for (const end = i + n; i < end; i += 2) out.push(Number(text.substr(i, 2)));
    } else {
      if (set !== 'B') { out.push(set ? 100 : 104); set = 'B'; }
      const c = text.charCodeAt(i);
      if (c < 32 || c > 126) throw new Error('В коде есть символ, который нельзя закодировать: ' + text[i]);
      out.push(c - 32); i++;
    }
  }
  let sum = out[0];
  for (let k = 1; k < out.length; k++) sum += out[k] * k;
  out.push(sum % 103, 106);
  return out.map(v => C128[v]).join('').split('').map(Number);
}

export interface LabelData {
  id: string; artist: string; album: string; year: number | null; country: string; genre: string; style: string;
  condition: string; price: number | null; label: string; catno: string; format: string;
}
/** orient: 'land' — страница 58×40 (этикетка как есть); 'port' — страница 40×58, этикетка повёрнута на 90°
 *  (для принтеров и телефонов, которые всегда печатают «книжной» страницей). */
export interface LabelOpt { dpi: number; price: boolean; perCopy: boolean; orient?: 'land' | 'port' }

const LABEL_FONT = 'Onest, Arial, sans-serif';
let fontsReady: Promise<unknown> | null = null;

export function splitCondition(c: string): [string, string][] {
  const parts = String(c || '').split(/\s*\/\s*/).map(x => x.trim()).filter(Boolean);
  if (parts.length >= 2) return [['ПЛАСТИНКА', parts[0]], ['КОНВЕРТ', parts[1]]];
  if (parts.length === 1) return [['СОСТОЯНИЕ', parts[0]]];
  return [];
}

export async function drawLabel(L: LabelData, opt: LabelOpt): Promise<HTMLCanvasElement> {
  fontsReady = fontsReady || Promise.all(['400', '500', '700', '800'].map(w => document.fonts.load(`${w} 20px Onest`, 'КаnaВ0₽').catch(() => undefined)));
  await fontsReady;
  const dpm = opt.dpi === 300 ? 12 : 8;
  const mm = (v: number) => v * dpm;
  const W = mm(58), H = mm(40), M = 2, CW = 54;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d')!;
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#000'; ctx.strokeStyle = '#000'; ctx.textBaseline = 'alphabetic';
  const font = (size: number, weight: number) => `${weight} ${mm(size)}px ${LABEL_FONT}`;
  // текст, который не помещается, сначала уменьшаем, потом обрезаем многоточием
  const text = (t: unknown, x: number, y: number, size: number, weight = 400, align: CanvasTextAlign = 'left', maxW = CW, minSize = size * 0.78) => {
    let s0 = String(t ?? '').trim();
    if (!s0) return 0;
    let s = size;
    ctx.font = font(s, weight);
    while (ctx.measureText(s0).width > mm(maxW) && s > minSize) { s -= 0.1; ctx.font = font(s, weight); }
    if (ctx.measureText(s0).width > mm(maxW)) {
      while (s0.length > 1 && ctx.measureText(s0 + '…').width > mm(maxW)) s0 = s0.slice(0, -1);
      s0 = s0.trimEnd() + '…';
    }
    ctx.textAlign = align;
    ctx.fillText(s0, mm(x), mm(y));
    return ctx.measureText(s0).width / dpm;
  };
  // шапка: магазин и формат; «Канавка/Стереодело» — только внутреннее деление, на этикетке всегда магазин
  const fmt = (L.format || '').replace(/\bVinyl\b\s*/i, '').replace(/\s*,\s*/g, ', ').trim();
  text('КАНАВКА', M, 4.2, 2.5, 800, 'left', 20);
  // формат крупно: LP, 2LP, 7"…
  if (fmt) text(fmt, 58 - M, 4.4, 3.2, 800, 'right', 30, 2.4); else text('Винил', 58 - M, 4.2, 2.2, 500, 'right', 34);
  ctx.fillRect(mm(M), mm(5.3), mm(CW), Math.max(1, Math.round(mm(0.25))));
  // релиз
  text(L.artist, M, 10.1, 4.3, 800, 'left', CW, 3.2);
  text(L.album, M, 14.2, 3.3, 500, 'left', CW, 2.6);
  const info = [[L.label, L.catno], [L.country, L.year, L.style || L.genre]].map(x => x.filter(Boolean).join(' · ')).filter(Boolean);
  info.forEach((t, i) => text(t, M, 17.8 + i * 3, 2.3, 400));
  // состояние и цена
  let x = M;
  for (const [cap, val] of splitCondition(L.condition)) {
    const w = 12.6, top = 22.2, h = 5.6;
    ctx.lineWidth = Math.max(1, Math.round(mm(0.3)));
    ctx.strokeRect(mm(x) + ctx.lineWidth / 2, mm(top) + ctx.lineWidth / 2, mm(w) - ctx.lineWidth, mm(h) - ctx.lineWidth);
    text(cap, x + w / 2, top + 1.9, 1.45, 700, 'center', w - 1);
    text(val, x + w / 2, top + 4.8, 2.9, 800, 'center', w - 1);
    x += w + 1.4;
  }
  if (opt.price && L.price != null) text(Number(L.price).toLocaleString('ru-RU') + ' ₽', 58 - M, 27.4, 5.4, 800, 'right', 58 - M - x - 1, 3.6);
  // штрихкод: целое число точек на модуль и белые поля по 10 модулей с каждой стороны
  const widths = code128(L.id);
  const modules = widths.reduce((a, b) => a + b, 0);
  let mod = Math.max(1, Math.round(mm(0.375)));
  while ((modules + 20) * mod > mm(CW) && mod > 1) mod--;
  let bx = Math.round((W - modules * mod) / 2);
  const by = Math.round(mm(28.6)), bh = Math.round(mm(7.6));
  widths.forEach((w, i) => { if (i % 2 === 0) ctx.fillRect(bx, by, w * mod, bh); bx += w * mod; });
  text(L.id, 29, 38.9, 2.3, 700, 'center', 40);
  // только чёрное и белое: термопринтеры плохо печатают серые края
  const img = ctx.getImageData(0, 0, W, H), d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const v = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11 < 150 ? 0 : 255;
    d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return cv;
}

/** Повернуть картинку этикетки на 90° по часовой стрелке. */
export async function rotateLabel(url: string): Promise<string> {
  const img = new Image(); img.src = url; await img.decode();
  const cv = document.createElement('canvas');
  cv.width = img.naturalHeight; cv.height = img.naturalWidth;
  const ctx = cv.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  ctx.translate(cv.width, 0); ctx.rotate(Math.PI / 2); ctx.drawImage(img, 0, 0);
  return cv.toDataURL('image/png');
}

export async function printLabelImages(urls: string[], orient: 'land' | 'port' = 'land') {
  let pa = $('#print-area');
  if (!pa) { pa = document.createElement('div'); pa.id = 'print-area'; document.body.append(pa); }
  const port = orient === 'port';
  const list = port ? await Promise.all(urls.map(rotateLabel)) : urls;
  // размер страницы задаём явно при каждой печати: «альбомная» 58×40 или «книжная» 40×58
  let st = document.getElementById('print-page') as HTMLStyleElement | null;
  if (!st) { st = document.createElement('style'); st.id = 'print-page'; document.head.append(st); }
  st.textContent = port ? '@media print { @page { size: 40mm 58mm; margin: 0; } }' : '@media print { @page { size: 58mm 40mm; margin: 0; } }';
  pa.classList.toggle('port', port);
  pa.innerHTML = list.map(u => `<div class="pl"><img src="${u}" alt=""></div>`).join('');
  await Promise.all($$<HTMLImageElement>('img', pa).map(i => i.decode().catch(() => undefined)));
  window.print();
}
