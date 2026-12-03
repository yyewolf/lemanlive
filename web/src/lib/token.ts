/** A design token resolved once to RGB through a canvas; the fallback when the token is missing or unparsable (or there is no DOM). */
export function tokenColor(name: string, fallback: [number, number, number]): [number, number, number] {
  if (typeof document === 'undefined') return fallback;
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!ctx || !value) return fallback;
  const sentinel = '#010203';
  ctx.fillStyle = sentinel;
  ctx.fillStyle = value; // an unparsable value is ignored and leaves the sentinel
  if (ctx.fillStyle === sentinel) return fallback;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}
