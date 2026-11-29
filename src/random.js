// Честный рандом: crypto.getRandomValues без смещения по модулю.

/** Случайное целое в [0, n). */
export function randomInt(n, rng = crypto) {
  if (!Number.isInteger(n) || n <= 0) throw new Error('randomInt: n должно быть > 0');
  const limit = Math.floor(0x100000000 / n) * n; // отбрасываем «хвост», чтобы не было смещения
  const buf = new Uint32Array(1);
  for (;;) {
    rng.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % n;
  }
}

/** Перемешивание Фишера–Йетса, возвращает новый массив. */
export function shuffle(arr, rng = crypto) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1, rng);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
