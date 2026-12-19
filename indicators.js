// Індикатори графіка та рівні підтримки/опору — перенос backend/indicators (ta.py, structure.py, levels.py).
// На прогноз не впливають, тому тут потрібна лише змістовна відповідність, а не побітова.

export function ema(a, n) {
  const out = new Array(a.length).fill(null), k = 2 / (n + 1)
  let e = null, cnt = 0
  for (let i = 0; i < a.length; i++) {
    e = e === null ? a[i] : a[i] * k + e * (1 - k)
    cnt++
    if (cnt >= n) out[i] = e
  }
  return out
}

export function atr(bars, n = 14) {
  const out = new Array(bars.length).fill(null)
  let e = null
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i], pc = i ? bars[i - 1].c : null
    const tr = pc === null ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc))
    e = e === null ? tr : e + (tr - e) / n
    if (i >= n - 1) out[i] = e
  }
  return out
}

export function rsi(c, n = 14) {
  const out = new Array(c.length).fill(null)
  let up = null, dn = null
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1]
    const u = Math.max(d, 0), w = -Math.min(d, 0)
    up = up === null ? u : up + (u - up) / n
    dn = dn === null ? w : dn + (w - dn) / n
    if (i >= n) out[i] = dn === 0 ? (up > 0 ? 100 : 50) : 100 - 100 / (1 + up / dn)
  }
  return out
}

function findPivots(h, l, k) {
  const out = []
  for (let i = k; i < h.length - k; i++) {
    let lh = -Infinity, rh = -Infinity, ll = Infinity, rl = Infinity
    for (let j = i - k; j < i; j++) { lh = Math.max(lh, h[j]); ll = Math.min(ll, l[j]) }
    for (let j = i + 1; j <= i + k; j++) { rh = Math.max(rh, h[j]); rl = Math.min(rl, l[j]) }
    if (h[i] > lh && h[i] >= rh) out.push({ i, price: h[i], kind: 'H' })
    if (l[i] < ll && l[i] <= rl) out.push({ i, price: l[i], kind: 'L' })
  }
  return out
}

function volumeProfile(bars, bins = 48, va = 0.70) {
  if (bars.length < 20) return null
  let lo = Infinity, hi = -Infinity
  for (const b of bars) { lo = Math.min(lo, b.l); hi = Math.max(hi, b.h) }
  if (!(hi > lo)) return null
  const step = (hi - lo) / bins, vol = new Array(bins).fill(0)
  const idx = (p) => Math.min(bins - 1, Math.max(0, Math.floor((p - lo) / step)))
  for (const b of bars) {
    if (!(b.v > 0)) continue
    const i0 = idx(b.l), i1 = idx(b.h)
    for (let i = i0; i <= i1; i++) vol[i] += b.v / (i1 - i0 + 1)
  }
  const total = vol.reduce((a, x) => a + x, 0)
  if (total <= 0) return null
  const poc = vol.indexOf(Math.max(...vol))
  let a = poc, z = poc, acc = vol[poc]
  while (acc < total * va && (a > 0 || z < bins - 1)) {
    const left = a > 0 ? vol[a - 1] : -1, right = z < bins - 1 ? vol[z + 1] : -1
    if (right >= left) acc += vol[++z]; else acc += vol[--a]
  }
  const mean = total / bins
  const sd = Math.sqrt(vol.reduce((s, x) => s + (x - mean) ** 2, 0) / bins)
  const center = (i) => lo + (i + 0.5) * step
  const hvn = []
  for (let i = 1; i < bins - 1; i++) if (vol[i] > vol[i - 1] && vol[i] >= vol[i + 1] && vol[i] > mean + 0.5 * sd) hvn.push(center(i))
  return { poc: center(poc), val: lo + a * step, vah: lo + (z + 1) * step, hvn }
}

function cluster(points, tol) {
  if (!points.length) return []
  const pts = [...points].sort((x, y) => x[0] - y[0])
  const groups = [[pts[0]]]
  for (const p of pts.slice(1)) {
    const g = groups[groups.length - 1]
    if (p[0] - g[g.length - 1][0] <= tol) g.push(p); else groups.push([p])
  }
  return groups.map((g) => {
    const w = g.reduce((s, x) => s + x[1], 0)
    return { price: g.reduce((s, x) => s + x[0] * x[1], 0) / w, weight: w,
      touches: g.filter((x) => x[2] === 'H' || x[2] === 'L').length, sources: [...new Set(g.map((x) => x[2]))] }
  })
}

/** Рівні підтримки й опору за закритими свічками (як backend/indicators/levels.support_resistance). */
export function levels(bars) {
  if (bars.length < 60) return { support: [], resistance: [] }
  const price = bars[bars.length - 1].c
  const a = atr(bars)
  const atrV = a[a.length - 1] || price * 0.002
  const tol = Math.max(0.6 * atrV, price * 0.0015)
  const n = bars.length
  const pts = findPivots(bars.map((b) => b.h), bars.map((b) => b.l), 4)
    .map((p) => [p.price, 1 + 2 * Math.exp(-(n - 1 - p.i) / 150), p.kind])
  const prof = volumeProfile(bars.slice(-300))
  if (prof) {
    pts.push([prof.poc, 3, 'POC'], [prof.vah, 1.5, 'VAH'], [prof.val, 1.5, 'VAL'])
    prof.hvn.forEach((x) => pts.push([x, 1, 'HVN']))
  }
  const lv = cluster(pts, tol).map((c) => ({
    price: c.price, touches: c.touches, sources: c.sources,
    strength: c.weight + (c.sources.length > 1 ? 1.5 : 0),
    kind: c.price < price ? 'support' : 'resistance',
    dist_pct: (c.price / price - 1) * 100,
  })).filter((x) => x.strength >= 2.2)
  return {
    support: lv.filter((x) => x.kind === 'support').sort((p, q) => q.price - p.price).slice(0, 4),
    resistance: lv.filter((x) => x.kind === 'resistance').sort((p, q) => p.price - q.price).slice(0, 4),
    atr: atrV,
  }
}

/** Свічки 5m → старший таймфрейм (лише для показу на графіку; остання неповна свічка лишається). */
export function resample(bars, minutes) {
  if (minutes === 5) return bars
  const span = minutes * 60000, out = []
  let cur = null
  for (const b of bars) {
    const key = Math.floor(b.t / span) * span
    if (!cur || cur.t !== key) { cur = { t: key, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }; out.push(cur) }
    else { cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l); cur.c = b.c; cur.v += b.v }
  }
  return out
}

export function sma(a, n) {
  const out = new Array(a.length).fill(null)
  let s = 0
  for (let i = 0; i < a.length; i++) {
    s += a[i]
    if (i >= n) s -= a[i - n]
    if (i >= n - 1) out[i] = s / n
  }
  return out
}

/** Смуги Боллінджера (20, 2σ) — як на ПК. */
export function bollinger(c, n = 20, k = 2) {
  const mid = sma(c, n), up = new Array(c.length).fill(null), lo = new Array(c.length).fill(null)
  for (let i = n - 1; i < c.length; i++) {
    let s = 0
    for (let j = i - n + 1; j <= i; j++) s += (c[j] - mid[i]) ** 2
    const sd = Math.sqrt(s / n)
    up[i] = mid[i] + k * sd; lo[i] = mid[i] - k * sd
  }
  return { mid, up, lo }
}

/** VWAP від початку доби (UTC). */
export function vwap(bars) {
  const out = []
  let day = null, pv = 0, vv = 0
  for (const b of bars) {
    const d = Math.floor(b.t / 86400000)
    if (d !== day) { day = d; pv = 0; vv = 0 }
    pv += ((b.h + b.l + b.c) / 3) * b.v; vv += b.v
    out.push(vv > 0 ? pv / vv : null)
  }
  return out
}

/** MACD (12, 26, 9). */
export function macd(c) {
  const e12 = ema(c, 12), e26 = ema(c, 26)
  const line = c.map((_, i) => (e12[i] == null || e26[i] == null ? null : e12[i] - e26[i]))
  const first = line.findIndex((x) => x != null)
  const sig = new Array(c.length).fill(null)
  if (first >= 0) {
    const s = ema(line.slice(first), 9)
    s.forEach((x, i) => { sig[first + i] = x })
  }
  return { line, sig, hist: line.map((x, i) => (x == null || sig[i] == null ? null : x - sig[i])) }
}
