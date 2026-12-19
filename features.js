// Ознаки моделі — точний перенос backend/model/features.py на JavaScript (для мобільної веб-версії).
// УВАГА: будь-яка зміна тут або в features.py має міняти FEATURE_VERSION в обох місцях;
// тест tests/test_web_parity.py порівнює результати Python і JS.
export const FEATURE_VERSION = 'f1-2026-12-19'
export const MIN_BARS = 1700
const BAR = 300000
const TF_BARS = { m15: 3, h1: 12, h4: 48 }
const NaN_ = NaN

const isNum = (x) => typeof x === 'number' && !Number.isNaN(x)
const nz = (x) => (x === 0 ? NaN_ : x)          // .replace(0, nan)
const fin = (x) => (Number.isFinite(x) ? x : NaN_)

// ---- віконні функції з семантикою pandas rolling(n, min_periods=n): NaN у вікні → NaN
function rolling(a, n, fn) {
  const out = new Array(a.length).fill(NaN_)
  for (let i = n - 1; i < a.length; i++) {
    let ok = true
    for (let j = i - n + 1; j <= i; j++) if (!isNum(a[j])) { ok = false; break }
    if (ok) out[i] = fn(a, i - n + 1, i + 1)
  }
  return out
}
const mean = (a, s, e) => { let t = 0; for (let i = s; i < e; i++) t += a[i]; return t / (e - s) }
const std = (a, s, e) => {
  const m = mean(a, s, e); let t = 0
  for (let i = s; i < e; i++) t += (a[i] - m) * (a[i] - m)
  return Math.sqrt(t / (e - s - 1))
}
const vmin = (a, s, e) => { let t = Infinity; for (let i = s; i < e; i++) if (a[i] < t) t = a[i]; return t }
const vmax = (a, s, e) => { let t = -Infinity; for (let i = s; i < e; i++) if (a[i] > t) t = a[i]; return t }
// швидкі ковзні середні/стд для довгих вікон (288, 864) — результат той самий у межах похибки float64
function rollMeanFast(a, n) {
  const out = new Array(a.length).fill(NaN_)
  let sum = 0, bad = 0
  for (let i = 0; i < a.length; i++) {
    if (isNum(a[i])) sum += a[i]; else bad++
    if (i >= n) { if (isNum(a[i - n])) sum -= a[i - n]; else bad-- }
    if (i >= n - 1 && bad === 0) out[i] = sum / n
  }
  return out
}
const rMean = (a, n) => (n >= 100 ? rollMeanFast(a, n) : rolling(a, n, mean))
const rStd = (a, n) => rolling(a, n, std)
const rMin = (a, n) => rolling(a, n, vmin)
const rMax = (a, n) => rolling(a, n, vmax)
const shift = (a, k) => a.map((_, i) => (i - k >= 0 ? a[i - k] : NaN_))
const logRatio = (a, b) => a.map((x, i) => fin(Math.log(x / b[i])))

export function sigma48(c) {
  const r = logRatio(c, shift(c, 1))
  return rStd(r, 48)
}

function rsiC(c, n = 14) {
  const d = c.map((x, i) => (i ? x - c[i - 1] : NaN_))
  const up = rMean(d.map((x) => (isNum(x) ? Math.max(x, 0) : NaN_)), n)
  const dn = rMean(d.map((x) => (isNum(x) ? -Math.min(x, 0) : NaN_)), n)
  return up.map((u, i) => {
    const w = dn[i]
    if (w === 0 && u > 0) return 100
    if (w === 0 && u === 0) return 50
    const rs = u / nz(w)
    return 100 - 100 / (1 + rs)
  })
}

function trueRange(h, l, c) {
  return h.map((x, i) => {
    const pc = i ? c[i - 1] : NaN_
    const vals = [x - l[i], Math.abs(x - pc), Math.abs(l[i] - pc)].filter(isNum)
    return vals.length ? Math.max(...vals) : NaN_
  })
}

/** Повні свічки старшого ТФ (як pandas resample(label='left', closed='left') + лише повні блоки). */
function resampleComplete(bars, k) {
  const span = k * BAR
  const out = []
  let cur = null
  for (const b of bars) {
    const key = Math.floor(b.t / span) * span
    if (!cur || cur.t !== key) {
      if (cur && cur.n === k) out.push(cur)
      cur = { t: key, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, n: 0 }
    } else {
      cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l); cur.c = b.c; cur.v += b.v
    }
    cur.n++
  }
  if (cur && cur.n === k) out.push(cur)
  return out
}

function tfBlock(d, p, withSma99) {
  const c = d.map((x) => x.c), h = d.map((x) => x.h), l = d.map((x) => x.l), v = d.map((x) => x.v)
  const atrMean = rMean(trueRange(h, l, c), 14)
  const atrPct = atrMean.map((x, i) => nz(x / c[i]))
  const f = {}
  const c1 = shift(c, 1), c3 = shift(c, 3)
  f[p + 'ret1'] = c.map((x, i) => fin(Math.log(x / c1[i]) / atrPct[i]))
  f[p + 'ret3'] = c.map((x, i) => fin(Math.log(x / c3[i]) / (atrPct[i] * Math.sqrt(3))))
  f[p + 'rsi'] = rsiC(c)
  const s25 = rMean(c, 25)
  f[p + 'd_sma25'] = c.map((x, i) => fin((x / s25[i] - 1) / atrPct[i]))
  if (withSma99) {
    const s99 = rMean(c, 99)
    f[p + 'd_sma99'] = c.map((x, i) => fin((x / s99[i] - 1) / atrPct[i]))
  }
  const m20 = rMean(c, 20), sd20 = rStd(c, 20)
  f[p + 'pctb'] = c.map((x, i) => fin((x - m20[i]) / (2 * nz(sd20[i]))))
  const m12 = rMean(c, 12), m26 = rMean(c, 26)
  f[p + 'macd'] = c.map((x, i) => fin((m12[i] - m26[i]) / x / atrPct[i]))
  const vm = rMean(v, 20), vs = rStd(v, 20)
  f[p + 'vol_z'] = v.map((x, i) => fin((x - vm[i]) / nz(vs[i])))
  f[p + 'atr_pct'] = atrPct.map((x) => fin(Math.log(x)))
  return f
}

/** Індекс останнього елемента times, що <= t (або -1). times — зростаючий масив. */
function lastLE(times, t, from = 0) {
  let i = from
  while (i + 1 < times.length && times[i + 1] <= t) i++
  return times[i] <= t ? i : -1
}

/**
 * bars: закриті 5m-свічки [{t,o,h,l,c,v,qv,tbv}] за зростанням часу (t — відкриття, мс UTC).
 * btc: те саме для BTC або null; funding: [[t, rate], ...] або null.
 * Повертає {names, rows} — rows[i] — об'єкт ознак для свічки i (значення в float32, як у Python).
 */
export function buildFeatures(bars, btc = null, funding = null) {
  const n = bars.length
  const t = bars.map((b) => b.t), o = bars.map((b) => b.o), h = bars.map((b) => b.h), l = bars.map((b) => b.l)
  const c = bars.map((b) => b.c), v = bars.map((b) => b.v)
  const sig48 = sigma48(c)
  const r1 = logRatio(c, shift(c, 1))
  const F = {}

  for (const k of [1, 3, 6, 12, 36, 72, 288]) {
    const ck = shift(c, k)
    F['zret' + k] = c.map((x, i) => fin(Math.log(x / ck[i]) / (sig48[i] * Math.sqrt(k))))
  }
  const sig12 = rStd(r1, 12), sig288 = rStd(r1, 288)
  F.ln_sig48 = sig48.map((x) => fin(Math.log(nz(x))))
  F.sig12_288 = sig12.map((x, i) => fin(x / nz(sig288[i])))
  F.sig48_288 = sig48.map((x, i) => fin(x / nz(sig288[i])))
  const atr = rMean(trueRange(h, l, c), 14)
  F.atr_pct = atr.map((x, i) => fin(Math.log(nz(x / c[i]))))

  const rs = rsiC(c, 14)
  F.rsi14 = rs
  const lo = rMin(rs, 14), hi = rMax(rs, 14)
  F.stoch_rsi = rs.map((x, i) => fin((x - lo[i]) / nz(hi[i] - lo[i])))
  const sma = {}
  for (const k of [7, 12, 20, 25, 26, 99]) sma[k] = rMean(c, k)
  const macd = c.map((_, i) => sma[12][i] - sma[26][i])
  const macd9 = rMean(macd, 9)
  F.macd = macd.map((x, i) => fin(x / c[i] / sig48[i]))
  F.macd_hist = macd.map((x, i) => fin((x - macd9[i]) / c[i] / sig48[i]))
  const sd20 = rStd(c, 20)
  F.pctb20 = c.map((x, i) => fin((x - sma[20][i]) / (2 * nz(sd20[i]))))
  F.bbw20 = sd20.map((x, i) => fin(4 * x / sma[20][i]))
  for (const k of [7, 25, 99]) F['d_sma' + k] = c.map((x, i) => fin((x / sma[k][i] - 1) / sig48[i]))
  const s25s6 = shift(sma[25], 6)
  F.slope_sma25 = c.map((x, i) => fin((sma[25][i] - s25s6[i]) / x / sig48[i]))

  const hasQv = bars.every((b) => b.qv != null)
  const m288 = rMean(v, 288), sd288v = rStd(v, 288)
  F.vol_z = v.map((x, i) => { const z = fin((x - m288[i]) / nz(sd288v[i])); return isNum(z) ? Math.min(6, Math.max(-6, z)) : z })
  const m12v = rMean(v, 12)
  F.vol_ratio12 = m12v.map((x, i) => fin(x / nz(m288[i])))
  if (bars.every((b) => b.tbv != null)) {
    const tbr = bars.map((b) => b.tbv / nz(b.v))
    const t12 = rMean(tbr, 12), t288 = rMean(tbr, 288)
    F.tbr12 = t12
    F.tbr_delta = t12.map((x, i) => x - t288[i])
  }
  for (const k of [288, 864]) {
    const ll = rMin(l, k), hh = rMax(h, k)
    F['range_pos' + k] = c.map((x, i) => fin((x - ll[i]) / nz(hh[i] - ll[i])))
  }
  // VWAP від початку доби (UTC)
  const dvw = new Array(n)
  let day = null, spv = 0, sv = 0
  for (let i = 0; i < n; i++) {
    const d = Math.floor(t[i] / 86400000)
    if (d !== day) { day = d; spv = 0; sv = 0 }
    spv += ((h[i] + l[i] + c[i]) / 3) * v[i]; sv += v[i]
    const pv = spv / nz(sv)
    dvw[i] = fin((c[i] / pv - 1) / sig48[i])
  }
  F.d_vwap = dvw
  if (hasQv) {
    const qm = rMean(bars.map((b) => b.qv), 288)
    F.ln_qv288 = qm.map((x) => fin(Math.log1p(x)))
  }
  F.hour_sin = t.map((x) => { const d = new Date(x); const hr = d.getUTCHours() + d.getUTCMinutes() / 60; return Math.sin(2 * Math.PI * hr / 24) })
  F.hour_cos = t.map((x) => { const d = new Date(x); const hr = d.getUTCHours() + d.getUTCMinutes() / 60; return Math.cos(2 * Math.PI * hr / 24) })

  // старші таймфрейми: блок стає доступним на 5m-свічці, що його закриває
  for (const [p, k] of Object.entries(TF_BARS)) {
    const d = resampleComplete(bars, k)
    if (d.length < 30) continue
    const blk = tfBlock(d, p + '_', p === 'h1')
    const avail = d.map((x) => x.t + (5 * k - 5) * 60000)
    let j = 0
    const idx = t.map((ti) => { if (avail[0] > ti) return -1; j = lastLE(avail, ti, j); return j })
    for (const [name, arr] of Object.entries(blk)) F[name] = idx.map((q) => (q < 0 ? NaN_ : arr[q]))
  }

  // ринковий фактор BTC: ціна BTC на той самий момент (не старіша за 15 хв)
  if (btc && btc.length) {
    const bt = btc.map((x) => x.t), bcl = btc.map((x) => x.c)
    let j = 0
    const bc = t.map((ti) => {
      if (bt[0] > ti) return NaN_
      j = lastLE(bt, ti, j)
      return ti - bt[j] <= 15 * 60000 ? bcl[j] : NaN_
    })
    const bs = sigma48(bc)
    const b12 = shift(bc, 12), b72 = shift(bc, 72)
    F.btc_zret12 = bc.map((x, i) => fin(Math.log(x / b12[i]) / (bs[i] * Math.sqrt(12))))
    F.btc_zret72 = bc.map((x, i) => fin(Math.log(x / b72[i]) / (bs[i] * Math.sqrt(72))))
    F.btc_ln_sig48 = bs.map((x) => fin(Math.log(nz(x))))
  }
  // funding: останнє відоме значення, у базисних пунктах
  if (funding && funding.length) {
    const fs = [...funding].sort((a, b) => a[0] - b[0])
    const ft = fs.map((x) => x[0])
    let j = 0
    F.funding_bps = t.map((ti) => {
      if (ft[0] > ti) return NaN_
      j = lastLE(ft, ti, j)
      return Math.min(50, Math.max(-50, fs[j][1] * 1e4))
    })
  }
  const names = Object.keys(F)
  const rows = new Array(n)
  for (let i = 0; i < n; i++) {
    const r = {}
    for (const k of names) { const x = F[k][i]; r[k] = isNum(x) && Number.isFinite(x) ? Math.fround(x) : NaN_ }
    rows[i] = r
  }
  return { names, rows }
}
