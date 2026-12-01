// Снимок с телефона → два JPEG: большой (до 1600 px, до 600 КБ) и миниатюра (480 px, до 100 КБ).
// Уменьшает сам телефон, чтобы на сервер уходило меньше 1 МБ и фото занимали мало места в хранилище.
const LIMITS = { full: { side: 1600, bytes: 600 * 1024 }, thumb: { side: 480, bytes: 100 * 1024 } };

async function load(file: File): Promise<ImageBitmap | HTMLImageElement> {
  if ('createImageBitmap' in window) {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { /* ниже — через <img> */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally { URL.revokeObjectURL(url); }
}

function shrink(src: ImageBitmap | HTMLImageElement, side: number, maxBytes: number): string {
  const w0 = src.width, h0 = src.height;
  let k = Math.min(1, side / Math.max(w0, h0));
  for (let pass = 0; pass < 4; pass++) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w0 * k)); c.height = Math.max(1, Math.round(h0 * k));
    const g = c.getContext('2d')!;
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(src, 0, 0, c.width, c.height);
    for (const q of [0.82, 0.72, 0.6, 0.5]) {
      const url = c.toDataURL('image/jpeg', q);
      // base64: 4 знака на 3 байта
      if ((url.length - 23) * 0.75 <= maxBytes) return url;
    }
    k *= 0.8;   // всё ещё велико — уменьшаем размер
  }
  throw new Error('Не получилось уменьшить фото. Попробуйте другой снимок.');
}

export async function photoPair(file: File): Promise<{ full: string; thumb: string }> {
  if (!/^image\//.test(file.type)) throw new Error('Выберите фото');
  const img = await load(file);
  return { full: shrink(img, LIMITS.full.side, LIMITS.full.bytes), thumb: shrink(img, LIMITS.thumb.side, LIMITS.thumb.bytes) };
}
