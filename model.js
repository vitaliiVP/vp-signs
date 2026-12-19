// Модель прогнозу в браузері: обхід дерев HistGradientBoosting, softmax і калібрування Платта.
// Формат моделі створює backend/webexport/export.py (model.json).
export const CLASS_DOWN = 0, CLASS_FLAT = 1, CLASS_UP = 2
export const HORIZON_BARS = { '15m': 3, '30m': 6, '1h': 12, '4h': 48, '1d': 288 }
const BARRIER_FLOOR = 0.0015

function logit(p) { const q = Math.min(1 - 1e-4, Math.max(1e-4, p)); return Math.log(q / (1 - q)) }

/** Ймовірності (вниз, бічний, вгору) для одного рядка ознак (об'єкт назва → число). */
export function predict(m, row) {
  const x = m.features.map((f) => { const v = row[f]; return v == null ? NaN : Math.fround(v) })
  const raw = m.baseline.slice()
  for (const it of m.trees) {
    for (let k = 0; k < it.length; k++) {
      const t = it[k]
      let i = 0
      while (!t.leaf[i]) {
        const v = x[t.f[i]]
        const left = Number.isNaN(v) ? t.m[i] === 1 : v <= t.t[i]
        i = left ? t.l[i] : t.r[i]
      }
      raw[k] += t.v[i]
    }
  }
  const mx = Math.max(...raw)
  const e = raw.map((r) => Math.exp(r - mx))
  const s = e.reduce((a, b) => a + b, 0)
  let P = [0, 0, 0]
  m.classes.forEach((cl, j) => { P[cl] = e[j] / s })
  if (m.calibrators && m.calibrators.length) {
    P = P.map((p, k) => 1 / (1 + Math.exp(-(m.calibrators[k].a * logit(p) + m.calibrators[k].b))))
    P = P.map((p) => Math.max(p, 1e-4))
    const z = P[0] + P[1] + P[2]
    P = P.map((p) => p / z)
  }
  return P
}

export function barrierWidth(sig, H) { return Math.max(sig * Math.sqrt(H), BARRIER_FLOOR) }

function moveRange(direction, exc, b) {
  if (!exc) return null
  const q = exc[direction === 'LONG' ? 'up' : 'down']
  if (!q) return null
  const sign = direction === 'LONG' ? 1 : -1
  const [lo, mid, hi] = q.map((x) => sign * x * b * 100)
  return { low: lo, mid, high: hi }
}

/**
 * Прогноз для одного горизонту — та сама логіка, що в backend/forecast/engine.py (без новин і мультитаймфреймового
 * аналізу: на телефоні їх немає, тому впевненість рахується спрощено і це позначено в інтерфейсі).
 * ctx: {price, sig48, ageS, funding, lsRatio, btcZ}
 */
export function forecast(m, row, ctx, horizon) {
  const status = m.status
  if (status === 'unvalidated') return { reason: 'модель не показала переваги на історії — прогноз не публікується' }
  row = { ...row }
  const notes = []
  const btcBad = m.features.filter((f) => f.startsWith('btc_') && !(row[f] != null && !Number.isNaN(row[f])))
  if (btcBad.length) {
    btcBad.forEach((f) => { const k = m.features.indexOf(f); row[f] = (m.medians && m.medians[k] != null) ? m.medians[k] : 0 })
    notes.push('ринковий фактор BTC недоступний — використано типове значення')
  }
  const missing = m.features.filter((f) => f !== 'funding_bps' && !(row[f] != null && !Number.isNaN(row[f])))
  if (missing.length) return { reason: `не вдалося обчислити ознаки (${missing.slice(0, 3).join(', ')})` }
  const P = predict(m, row)
  const pu = P[CLASS_UP], pd = P[CLASS_DOWN], pf = P[CLASS_FLAT]
  const b = barrierWidth(ctx.sig48, HORIZON_BARS[horizon])
  const mu = (m.meta && m.meta.mu0) || { long: 0, short: 0 }
  const evL = (pu - pd) * b + pf * mu.long - m.cost_rt
  const evS = (pd - pu) * b + pf * mu.short - m.cost_rt
  const direction = pu >= pd ? 'LONG' : 'SHORT'
  const pDir = pu + pd > 0 ? Math.max(pu, pd) / (pu + pd) : 0.5
  const trade = direction === 'LONG' ? (evL > 0 && evL >= evS && pu - pd >= m.min_dir_margin)
    : (evS > 0 && evS > evL && pd - pu >= m.min_dir_margin)
  // голоси контексту, доступні на телефоні: funding, лонг/шорт, BTC (як у engine.context_votes)
  const votes = []
  const vote = (name, val, w) => { if (val != null && Number.isFinite(val)) votes.push({ name, vote: Math.abs(val) < 0.15 ? 0 : Math.max(-1, Math.min(1, val)), weight: w }) }
  if (ctx.funding != null) { const bps = ctx.funding * 1e4; vote('Funding', Math.abs(bps) < 2 ? 0 : -Math.max(-1, Math.min(1, bps / 6)), 0.10) }
  if (ctx.lsRatio) vote('Лонг/шорт', ctx.lsRatio >= 0.8 && ctx.lsRatio <= 1.5 ? 0 : -Math.max(-1, Math.min(1, ctx.lsRatio - 1)), 0.10)
  if (ctx.btcZ != null) vote('BTC', Math.tanh(ctx.btcZ / 2), 0.10)
  const sgn = direction === 'LONG' ? 1 : -1
  const act = votes.filter((v) => v.vote !== 0)
  const wsum = act.reduce((a, v) => a + v.weight * Math.abs(v.vote), 0)
  const agree = wsum ? act.filter((v) => Math.sign(v.vote) === sgn).reduce((a, v) => a + v.weight * Math.abs(v.vote), 0) / wsum : null
  // впевненість — engine.confidence_of без мультитаймфреймової складової (вона нейтральна, 0.5)
  const statusF = { validated: 1.0, probabilities_only: 0.6, unvalidated: 0.25 }[status] ?? 0.25
  const margin = Math.max(0, Math.min(1, (pDir - 0.5) / 0.2))
  const fresh = ctx.ageS > 360 ? Math.max(0, Math.min(1, 1 - (ctx.ageS - 360) / 840)) : 1
  const score = 0.30 * statusF + 0.25 * margin + 0.20 * 0.5 + 0.15 * (agree ?? 0.5) + 0.10 * fresh
  let level = score >= 0.70 ? 'high' : score >= 0.45 ? 'medium' : 'low'
  if (status === 'probabilities_only' && level === 'high') level = 'medium'
  return {
    direction, p_up: pu, p_down: pd, p_flat: pf, p_dir: pDir, barrier: b,
    up_price: ctx.price * (1 + b), down_price: ctx.price * (1 - b),
    move_pct: moveRange(direction, m.meta && m.meta.excursion, b),
    trade_signal: trade, ev_net: direction === 'LONG' ? evL : evS,
    confidence: { level, score: Math.round(score * 1000) / 1000, simplified: true },
    strength: Math.abs(pu - pd) < 0.03 ? 'weak' : Math.abs(pu - pd) < 0.10 ? 'moderate' : 'strong',
    votes, status, notes,
  }
}
