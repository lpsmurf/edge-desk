/**
 * Standard normal CDF Φ(x).
 *
 * Hart (1968) double-precision rational approximation as published by G. West,
 * "Better approximations to cumulative normal functions", Wilmott Magazine (2005).
 * Absolute error is around 1e-14 over the real line, well inside the 1e-7 we need.
 * It is computed on |x| and reflected, so Φ(−x) = 1 − Φ(x) holds by construction and
 * small tail values (e.g. Φ(−6) ≈ 9.87e-10) keep their relative precision.
 */
export function normCdf(x: number): number {
  if (Number.isNaN(x)) throw new RangeError("normCdf: x is NaN");
  const a = Math.abs(x);
  let tail: number; // Φ(−|x|)
  if (a > 37) {
    tail = 0;
  } else {
    const e = Math.exp((-a * a) / 2);
    if (a < 7.07106781186547) {
      let num = 3.52624965998911e-2 * a + 0.700383064443688;
      num = num * a + 6.37396220353165;
      num = num * a + 33.912866078383;
      num = num * a + 112.079291497871;
      num = num * a + 221.213596169931;
      num = num * a + 220.206867912376;
      let den = 8.83883476483184e-2 * a + 1.75566716318264;
      den = den * a + 16.064177579207;
      den = den * a + 86.7807322029461;
      den = den * a + 296.564248779674;
      den = den * a + 637.333633378831;
      den = den * a + 793.826512519948;
      den = den * a + 440.413735824752;
      tail = (e * num) / den;
    } else {
      // Continued fraction for the far tail.
      let cf = a + 0.65;
      cf = a + 4 / cf;
      cf = a + 3 / cf;
      cf = a + 2 / cf;
      cf = a + 1 / cf;
      tail = e / cf / 2.506628274631;
    }
  }
  return x > 0 ? 1 - tail : tail;
}
