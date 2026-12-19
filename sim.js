// Кабінет моделювання на телефоні: віртуальний ф'ючерсний рахунок (USDT-M), зберігається лише в цьому браузері.
// Правила ті самі, що в backend/paper/engine.py: taker 0,05%, maker 0,02%, проковзування 0,01%,
// ліквідація за підтримувальною маржею 0,5%, funding кожні 8 год за фактичною ставкою Binance.
// Стоп/тейк/ліквідацію перевіряємо по хвилинних свічках від останньої перевірки — тож спрацювання,
// що сталися, поки телефон «спав», теж враховуються (якщо в одній свічці і стоп, і тейк — рахуємо стоп).

export const TAKER = 0.0005, MAKER = 0.0002, SLIP = 0.0001, MMR = 0.005, START_BALANCE = 1000
const KEY = 'vp-sim-v1'
const FAPI = 'https://fapi.binance.com'

export const liqPrice = (side, entry, lev) => (side === 'LONG' ? entry * (1 - 1 / lev + MMR) : entry * (1 + 1 / lev - MMR))

export function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY))
    if (s && Array.isArray(s.positions)) return s
  } catch (e) { /* пошкоджено або недоступно */ }
  return { balance: START_BALANCE, positions: [], nextId: 1 }
}
export function save(st) { try { localStorage.setItem(KEY, JSON.stringify(st)) } catch (e) { /* приватний режим */ } }
export function reset() { const s = { balance: START_BALANCE, positions: [], nextId: 1 }; save(s); return s }

export class SimError extends Error {}

/** Нова угода. o: {symbol, side, type:'market'|'limit', margin, lev, limit, sl, tp, mark, meta} */
export function place(st, o) {
  const lev = Number(o.lev), margin = Number(o.margin)
  if (!(lev >= 1 && lev <= 125)) throw new SimError('Плече від 1 до 125')
  if (!(margin > 0)) throw new SimError('Маржа має бути більше нуля')
  if (!(o.mark > 0)) throw new SimError('Ще немає ціни — спробуй за кілька секунд')
  const limit = o.type === 'limit' ? Number(o.limit) : null
  if (o.type === 'limit' && !(limit > 0)) throw new SimError('Вкажи ціну ліміту')
  const ref = limit || o.mark
  const notional = margin * lev
  const fee = notional * (o.type === 'limit' ? MAKER : TAKER)
  if (margin + fee > st.balance + 1e-9) throw new SimError(`Недостатньо коштів: доступно ${st.balance.toFixed(2)} USDT`)
  const sl = o.sl ? Number(o.sl) : null, tp = o.tp ? Number(o.tp) : null
  if (sl && ((o.side === 'LONG' && sl >= ref) || (o.side === 'SHORT' && sl <= ref))) throw new SimError('Стоп-лос має бути з боку збитку від ціни входу')
  if (tp && ((o.side === 'LONG' && tp <= ref) || (o.side === 'SHORT' && tp >= ref))) throw new SimError('Тейк-профіт має бути з боку прибутку від ціни входу')
  const now = Date.now()
  const p = { id: st.nextId++, symbol: o.symbol, side: o.side, type: o.type, status: 'pending', limit, qty: notional / ref,
    lev, margin, sl, tp, fees: fee, funding: 0, created: now, checked: now, meta: o.meta || null }
  st.balance -= margin + fee
  if (o.type === 'market') fill(p, o.side === 'LONG' ? o.mark * (1 + SLIP) : o.mark * (1 - SLIP), now)
  st.positions.unshift(p)
  save(st)
  return p
}

function fill(p, px, t) {
  p.status = 'open'; p.entry = px; p.opened = t; p.liq = liqPrice(p.side, px, p.lev)
  p.qty = (p.margin * p.lev) / px
}

export function close(st, p, reason, price, t = Date.now()) {
  if (p.status === 'pending') {
    st.balance += p.margin + p.fees
    Object.assign(p, { status: 'cancelled', closed: t, reason: 'скасовано' })
  } else if (p.status === 'open') {
    const sgn = p.side === 'LONG' ? 1 : -1
    let px = reason === 'ліквідація' ? price : price * (1 - SLIP * sgn)
    let gross = sgn * (px - p.entry) * p.qty
    let fee = px * p.qty * TAKER
    if (reason === 'ліквідація') { gross = -p.margin; fee = 0; px = price }
    const pnl = gross - fee - p.fees + p.funding
    st.balance += Math.max(0, p.margin + gross - fee + p.funding)
    Object.assign(p, { status: 'closed', closed: t, exit: px, pnl, fees: p.fees + fee, reason })
  }
  save(st)
}

export function modify(st, p, k, v) {
  const x = v == null || v === '' ? null : Number(String(v).replace(',', '.'))
  if (x != null && !(x > 0)) throw new SimError('Неправильна ціна')
  p[k] = x
  save(st)
}

/** Поточний результат відкритої позиції за ціною mark. */
export function unrealized(p, mark) {
  if (p.status !== 'open' || !mark) return null
  const sgn = p.side === 'LONG' ? 1 : -1
  const pnl = sgn * (mark - p.entry) * p.qty - p.fees - mark * p.qty * TAKER + p.funding
  return { pnl, roi: pnl / p.margin * 100 }
}

async function getJSON(url) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 15000)
  let r
  try { r = await fetch(url, { signal: ctl.signal }) } finally { clearTimeout(timer) }
  if (!r.ok) throw new Error(r.status)
  return r.json()
}

/** Перевіряє всі активні позиції по хвилинних свічках від останньої перевірки. Повертає перелік подій. */
export async function check(st) {
  const events = []
  const active = st.positions.filter((p) => p.status === 'open' || p.status === 'pending')
  for (const p of active) {
    let start = p.checked || p.created
    try {
      const ks = await getJSON(`${FAPI}/fapi/v1/markPriceKlines?symbol=${p.symbol}&interval=1m&startTime=${start - 60000}&limit=1000`)
      const now = Date.now()
      for (const k of ks) {
        const t = k[0], hi = +k[2], lo = +k[3], cl = +k[4]
        if (t + 60000 <= start) continue
        if (p.status === 'pending') {
          if ((p.side === 'LONG' && lo <= p.limit) || (p.side === 'SHORT' && hi >= p.limit)) { fill(p, p.limit, t); events.push(`${p.symbol}: лімітний ордер виконано`) }
          continue
        }
        const long_ = p.side === 'LONG'
        const hitLiq = long_ ? lo <= p.liq : hi >= p.liq
        const hitSl = p.sl && (long_ ? lo <= p.sl : hi >= p.sl)
        const hitTp = p.tp && (long_ ? hi >= p.tp : lo <= p.tp)
        // у межах однієї хвилини невідомо, що було першим — песимістично: спершу збиток
        if (hitSl && (!hitLiq || (long_ ? p.sl >= p.liq : p.sl <= p.liq))) { close(st, p, 'стоп-лос', p.sl, t + 60000); break }
        if (hitLiq) { close(st, p, 'ліквідація', p.liq, t + 60000); break }
        if (hitTp) { close(st, p, 'тейк-профіт', p.tp, t + 60000); break }
        p.lastMark = cl
      }
      if (p.status === 'closed') events.push(`${p.symbol}: ${p.reason}, результат ${p.pnl >= 0 ? '+' : ''}${p.pnl.toFixed(2)} USDT`)
      if (p.status === 'open') {
        const fr = await getJSON(`${FAPI}/fapi/v1/fundingRate?symbol=${p.symbol}&startTime=${Math.max(p.opened, start) + 1}&limit=100`).catch(() => [])
        for (const f of fr) {
          if (f.fundingTime <= p.opened || f.fundingTime <= (p.fundedTo || 0)) continue
          const sgn = p.side === 'LONG' ? 1 : -1
          const markF = +f.markPrice || p.lastMark || p.entry
          p.funding += -sgn * (+f.fundingRate) * p.qty * markF
          p.fundedTo = f.fundingTime
        }
      }
      // остання свічка ще не закрита — перевіримо її ще раз наступного разу
      p.checked = ks.length ? Math.min(now, ks[ks.length - 1][0]) : now
    } catch (e) { /* немає мережі — спробуємо пізніше */ }
  }
  save(st)
  return events
}
