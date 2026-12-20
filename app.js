// Crypto Signs — мобільна версія. Дані бере сам телефон напряму з Binance Futures,
// модель і перелік монет приходять з ПК (GitHub Pages). Нічого не збирає і не зберігає на сервері.
import { buildFeatures, FEATURE_VERSION, MIN_BARS } from './features.js?v=781b6f348819'
import { forecast, HORIZON_BARS, touchProb } from './model.js?v=e352e79acd24'
import { levels, ema, rsi, resample, bollinger, vwap, macd } from './indicators.js?v=c9eb83979c92'
import * as sim from './sim.js?v=2865ee2d8e4f'

const FAPI = 'https://fapi.binance.com'
const BAR = 300000
const NEED_BARS = 2000
const SYNC_EVERY = 3 * 60 * 1000
const MAX_BAR_AGE_S = 12 * 60
const HORIZONS = ['5m', '15m', '30m', '1h', '4h', '1d']
const LOCAL_HORIZONS = ['15m', '30m', '1h', '4h', '1d']   // те, що телефон уміє порахувати сам (поточне ядро)
const H_LABEL = { '5m': '5 хв', '15m': '15 хв', '30m': '30 хв', '1h': '1 год', '4h': '4 год', '1d': '1 день' }
const TFS = [['5m', 5], ['15m', 15], ['30m', 30], ['1h', 60], ['4h', 240]]
const TF_HORIZON = { '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1h', '4h': '4h' }
const STATUS_UA = { core2: 'нове ядро на ПК (ансамбль моделей, калібрування, перевірка на історії)', validated: 'перевірена на історії', probabilities_only: 'ймовірності відкалібровані, перевага не підтверджена', unvalidated: 'не пройшла перевірку' }
const DEFAULT_COINS = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP'].map((b) => ({ base: b, symbol: b + 'USDT', name: b, pinned: false }))

function lsGet(k, def) { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? def : v } catch (e) { return def } }
function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)) } catch (e) { /* приватний режим */ } }
const S = {
  ver: null, appV: '', cfg: { coins: DEFAULT_COINS, cost_rt: 0.0012 }, models: {},
  horizon: localStorage.getItem('h') || '1h', data: {}, btc: null, err: null, loading: false,
  route: { view: 'list' }, tf: localStorage.getItem('tf') || '15m', showFc: true, showLv: true, chart: null, series: null,
  marks: {}, sim: null, armed: null, ordErr: '', lastBase: null,
  form: { side: 'LONG', type: 'market', margin: '50', lev: 5, limit: '', sl: '', tp: '' },
  pins: new Set(lsGet('vp-pins', [])), tools: { lv: true, ema: true, bb: false, vwap: false, vol: true, rsi: false, macd: false, ...lsGet('vp-tools', {}) },
  search: { open: false, q: '', list: null, at: 0 }, charts: [],
  listSort: lsGet('vp-sort', { key: 'fc', dir: -1 }), listFilter: lsGet('vp-filter', 'all'), showFilters: false,
}
const $ = (sel, el = document) => el.querySelector(sel)
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

// ---------------------------------------------------------------- дані Binance
async function getJSON(url, opts, timeoutMs = 15000) {
  // без тайм-ауту один «завислий» запит на мобільному інтернеті зупиняв усе оновлення
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  let r
  try { r = await fetch(url, { ...(opts || {}), signal: ctl.signal }) } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'немає відповіді від Binance' : 'немає з\'єднання')
  } finally { clearTimeout(timer) }
  if (!r.ok) throw new Error(`${r.status} ${r.statusText || ''}`.trim())
  return r.json()
}
const toBar = (k) => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5], ct: k[6], qv: +k[7], tbv: +k[9] })

async function klines(symbol, n = NEED_BARS) {
  const out = []
  let end = null
  while (out.length < n) {
    const lim = Math.min(1000, n - out.length + 1)
    const q = `${FAPI}/fapi/v1/klines?symbol=${symbol}&interval=5m&limit=${lim}` + (end ? `&endTime=${end}` : '')
    const rows = await getJSON(q)
    if (!rows.length) break
    out.unshift(...rows.map(toBar))
    end = rows[0][0] - 1
    if (rows.length < lim) break
  }
  const seen = new Set()
  return out.filter((b) => (seen.has(b.t) ? false : seen.add(b.t)))
}
const closedOnly = (bars) => bars.filter((b) => b.ct < Date.now())

async function loadCoin(c) {
  const [bars, fr, prem, ls, tick] = await Promise.all([
    klines(c.symbol),
    getJSON(`${FAPI}/fapi/v1/fundingRate?symbol=${c.symbol}&limit=60`).catch(() => []),
    getJSON(`${FAPI}/fapi/v1/premiumIndex?symbol=${c.symbol}`).catch(() => null),
    getJSON(`${FAPI}/futures/data/globalLongShortAccountRatio?symbol=${c.symbol}&period=5m&limit=1`).catch(() => []),
    getJSON(`${FAPI}/fapi/v1/ticker/24hr?symbol=${c.symbol}`).catch(() => null),
  ])
  return {
    base: c.base || c.symbol.replace(/USDT$/, ''), bars, at: Date.now(),
    funding: fr.map((x) => [x.fundingTime, +x.fundingRate]),
    fundingNow: prem ? +prem.lastFundingRate : null,
    ls: ls && ls[0] ? +ls[0].longShortRatio : null,
    chg24: tick ? +tick.priceChangePercent : null,
  }
}

// ---------------------------------------------------------------- монети: з ПК + закріплені на телефоні
function allCoins() {
  const out = S.cfg.coins.map((c) => ({ ...c, pinnedPc: !!c.pinned, pinned: !!c.pinned || S.pins.has(c.base) }))
  for (const b of S.pins) if (!out.find((c) => c.base === b)) out.push({ base: b, symbol: b + 'USDT', name: '', pinned: true, local: true })
  return out.sort((a, b) => (b.pinned - a.pinned))
}
function togglePin(base) {
  const pc = S.cfg.coins.find((c) => c.base === base && c.pinned)
  if (S.pins.has(base)) { S.pins.delete(base); toast(`${base} відкріплено на телефоні`) }
  else if (pc) { toast(`${base} закріплено на ПК — відкріпити можна в програмі на ПК`); return }
  else { S.pins.add(base); toast(`${base} закріплено`); ensureCoin(base) }
  lsSet('vp-pins', [...S.pins])
}

// ---------------------------------------------------------------- прогноз
function computeForecasts(d) {
  const closed = closedOnly(d.bars)
  const res = {}
  if (closed.length < MIN_BARS) { for (const h of HORIZONS) res[h] = { reason: `замало свічок: ${closed.length} із ${MIN_BARS}` }; return overlaySnap(d, res) }
  const last = closed[closed.length - 1]
  const ageS = (Date.now() - (last.t + BAR)) / 1000
  const tail = closed.slice(-MIN_BARS)
  const miss = (MIN_BARS - 1) - (last.t - tail[0].t) / BAR
  const btcClosed = S.btc ? closedOnly(S.btc.bars) : null
  let feats = null
  for (const h of LOCAL_HORIZONS) {
    const m = S.models[h]
    if (!m) { res[h] = { reason: S.ver && S.ver.models && S.ver.models[h] ? 'модель завантажується…' : 'модель для цього горизонту ще не навчена' }; continue }
    if (ageS > MAX_BAR_AGE_S) { res[h] = { reason: `дані неактуальні: остання свічка закрилась ${Math.round(ageS / 60)} хв тому` }; continue }
    if (Math.abs(miss) / MIN_BARS > 0.01) { res[h] = { reason: `у даних пропущено ${Math.abs(miss)} свічок — прогноз ненадійний` }; continue }
    if (!feats) feats = buildFeatures(closed, btcClosed, d.funding.length ? d.funding : null)
    const row = feats.rows[feats.rows.length - 1]
    const sig = sigmaLast(closed)
    res[h] = forecast(m, row, { price: last.c, sig48: sig, ageS, funding: d.fundingNow, lsRatio: d.ls, btcZ: row.btc_zret12 }, h)
    res[h].bar_t = last.t
    res[h].valid_until = last.t + BAR + HORIZON_BARS[h] * BAR
  }
  return overlaySnap(d, res)
}
// Прогнози нового ядра з ПК (оновлюються раз на 15 хв). Свіжі — замінюють локальний розрахунок;
// застарілі (ПК вимкнений) — не показуємо як актуальні: лишається локальний прогноз поточного ядра.
const SNAP_MAX_AGE = { '5m': 20 * 60e3, '15m': 25 * 60e3, '30m': 35 * 60e3, '1h': 70 * 60e3, '4h': 4 * 3600e3, '1d': 24 * 3600e3 }
function overlaySnap(d, res) {
  const snap = S.snap
  const fc = snap && snap.fc && d.base ? snap.fc[d.base] : null
  for (const h of HORIZONS) {
    const x = fc && fc[h]
    const fresh = x && snap.at && Date.now() - snap.at <= SNAP_MAX_AGE[h]
    if (fresh) res[h] = { ...x, pc: true, pc_at: snap.at }
    else if (!res[h]) res[h] = { reason: snap ? `прогноз з ПК застарів (оновлено ${new Date(snap.at).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' })}) — увімкни програму на ПК` : 'прогноз на 5 хв дає лише програма на ПК — чекаю синхронізації' }
  }
  return res
}
async function loadSnap() {
  if (!S.ver || !S.ver.forecasts || S.snapV === S.ver.forecasts) return
  try { S.snap = await getJSON('forecasts.json?v=' + S.ver.forecasts); S.snapV = S.ver.forecasts } catch (e) { /* наступного разу */ }
}
function sigmaLast(bars) {
  const c = bars.slice(-49).map((b) => b.c), r = []
  for (let i = 1; i < c.length; i++) r.push(Math.log(c[i] / c[i - 1]))
  const m = r.reduce((a, x) => a + x, 0) / r.length
  return Math.sqrt(r.reduce((a, x) => a + (x - m) ** 2, 0) / (r.length - 1))
}

// ---------------------------------------------------------------- синхронізація з ПК
async function fetchVersion() {
  const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' })
  if (!r.ok) throw new Error('version.json ' + r.status)
  return r.json()
}
async function loadModel(h) {
  const mv = S.ver && S.ver.models && S.ver.models[h]
  if (!mv) { delete S.models[h]; return }
  if (S.models[h] && S.models[h]._hash === mv.hash) return
  const m = await getJSON(`models/${h}.json?v=${mv.hash}`)
  m._hash = mv.hash
  S.models[h] = m
}
async function applyVersion(ver, first = false) {
  if (ver.feature_version !== FEATURE_VERSION || (!first && ver.app !== S.appV)) {
    // змінилась сама сторінка або розрахунок ознак — перезавантажуємось на нову версію
    if (!first) { location.reload(); return false }
  }
  const cfgChanged = !S.ver || S.ver.config !== ver.config
  S.ver = ver
  if (cfgChanged) {
    try { S.cfg = await getJSON('config.json?v=' + ver.config) } catch (e) { /* лишаємо попередній */ }
    if (!S.cfg.coins || !S.cfg.coins.length) S.cfg.coins = DEFAULT_COINS
  }
  await Promise.all(LOCAL_HORIZONS.map((h) => loadModel(h).catch((e) => console.warn('model', h, e))))
  await loadSnap()
  if (S.journal && S.journalV !== ver.journal) await loadJournal()
  return true
}
// ---------------------------------------------------------------- журнал угод (з ПК: автор, модель, тест скальпу)
async function loadJournal() {
  if (!S.ver || !S.ver.journal) return
  try { S.journal = await getJSON('journal.json?v=' + S.ver.journal); S.journalV = S.ver.journal } catch (e) { S.journalErr = e.message }
}
const JR_ACC = [['user', 'Автор'], ['model', 'Модель'], ['test', 'Тест скальпу']]
function journalView() {
  const acc = S.jrAcc || 'user'
  let rows = (S.journal && S.journal.accounts && S.journal.accounts[acc]) || []
  if (acc === 'user') {
    // твої угоди з телефона (віртуальний рахунок моделювання) разом з угодами з ПК
    const ph = S.sim.positions.filter((p) => p.status === 'closed' || p.status === 'open').map((p) => ({
      symbol: p.symbol, side: p.side, status: p.status, leverage: p.lev, margin: p.margin, entry: p.entry, exit: p.exit,
      sl: p.sl, tp: p.tp, pnl: p.status === 'closed' ? p.pnl : null, roi_pct: p.status === 'closed' ? p.pnl / p.margin * 100 : null,
      reason: p.reason, opened: p.opened, closed: p.closed, src: 'телефон', fc: p.meta ? { horizon: p.meta.horizon, p_dir: p.meta.p_dir } : null }))
    rows = [...ph, ...rows.map((r) => ({ ...r, src: 'ПК' }))]
  }
  rows = rows.filter((r) => S.jrRes === 'win' ? r.pnl > 0 : S.jrRes === 'loss' ? r.pnl != null && r.pnl <= 0 : true)
  rows.sort((a, b) => (b.closed || b.opened || 0) - (a.closed || a.opened || 0))
  const closed = rows.filter((r) => r.status === 'closed' && r.pnl != null)
  const tot = closed.reduce((a, r) => a + r.pnl, 0), wins = closed.filter((r) => r.pnl > 0).length
  const reasons = {}
  closed.forEach((r) => { reasons[r.reason] = (reasons[r.reason] || 0) + 1 })
  const dt = (t) => t ? new Date(t).toLocaleString('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'
  const list = rows.slice(0, 300).map((r) => `<li class="jr">
      <div class="jr-top"><b>${esc(r.symbol.replace(/USDT$/, ''))}</b> <span class="${r.side === 'LONG' ? 'up' : 'down'}">${r.side} ${r.leverage}x</span>
        ${r.src ? `<small class="muted">${r.src}</small>` : ''}
        <b class="num ${r.pnl == null ? 'muted' : r.pnl >= 0 ? 'up' : 'down'}">${r.pnl == null ? 'відкрита' : (r.pnl >= 0 ? '+' : '') + r.pnl.toFixed(2) + ' USDT'}</b></div>
      <div class="jr-mid small num"><span>${fmtP(r.entry)} → ${fmtP(r.exit)}</span><span class="muted">${r.roi_pct != null ? sgnPct(r.roi_pct, 1) : ''}</span></div>
      <div class="jr-bot small muted"><span>${dt(r.opened)} → ${r.closed ? hhmm(r.closed) : '…'}</span><span>${esc(r.reason || '')}</span>
        ${r.fc && r.fc.p_dir ? `<span>прогноз ${r.fc.horizon || ''} ${pct(r.fc.p_dir)}</span>` : ''}</div>
    </li>`).join('')
  return `${header()}
  <nav class="tfs jr-acc" aria-label="Чиї угоди">${JR_ACC.map(([k, l]) => `<button class="${acc === k ? 'on' : ''}" data-jracc="${k}">${l}</button>`).join('')}</nav>
  <nav class="tfs" aria-label="Результат">${[['all', 'Усі'], ['win', 'У плюсі'], ['loss', 'У мінусі']].map(([k, l]) =>
    `<button class="${(S.jrRes || 'all') === k ? 'on' : ''}" data-jrres="${k}">${l}</button>`).join('')}</nav>
  <section class="card jr-sum">
    <div><span class="muted small">Угод</span><b class="num">${closed.length}</b></div>
    <div><span class="muted small">У плюсі</span><b class="num">${wins}${closed.length ? ` (${Math.round(100 * wins / closed.length)}%)` : ''}</b></div>
    <div><span class="muted small">Разом</span><b class="num ${tot >= 0 ? 'up' : 'down'}">${tot >= 0 ? '+' : ''}${tot.toFixed(2)}</b></div>
    ${Object.keys(reasons).length ? `<p class="small muted">${Object.entries(reasons).map(([k, v]) => `${esc(k)}: ${v}`).join(' · ')}</p>` : ''}
  </section>
  ${!S.journal ? `<p class="muted pad">${S.journalErr ? 'Не вдалося завантажити журнал: ' + esc(S.journalErr) : (S.ver && S.ver.journal ? 'Завантажую журнал з ПК…' : 'Журнал ще не опубліковано з ПК.')}</p>` : ''}
  <ul class="jr-list">${list || '<li class="muted pad">Угод немає.</li>'}</ul>
  <p class="foot muted">${acc === 'test' ? 'Тест скальпу — угоди на історії за прогнозом моделі, навченої лише на даних до тесту.' : acc === 'model' ? 'Угоди, які модель відкривала сама (бот на ПК).' : 'Твої угоди: з віртуального рахунку на ПК і з моделювання на цьому телефоні.'} Журнал з ПК оновлюється кожні кілька хвилин.</p>`
}
async function syncLoop() {
  try {
    const ver = await fetchVersion()
    if (!S.ver || ver.id !== S.ver.id) {
      const ok = await applyVersion(ver)
      if (ok) { recomputeAll(); render() }
    }
  } catch (e) { /* без мережі — спробуємо наступного разу */ }
  setTimeout(syncLoop, SYNC_EVERY)
}

// ---------------------------------------------------------------- оновлення даних
function recomputeAll() {
  for (const d of Object.values(S.data)) if (d && d.bars) d.fc = computeForecasts(d)
}
async function refresh() {
  if (S.loading) return
  S.loading = true; S.err = null
  render()
  try {
    S.btc = await loadCoin({ symbol: 'BTCUSDT' })
    const coins = allCoins()
    for (let i = 0; i < coins.length; i += 3) {
      await Promise.all(coins.slice(i, i + 3).map(async (c) => {
        try {
          const d = c.symbol === 'BTCUSDT' ? S.btc : await loadCoin(c)
          d.fc = computeForecasts(d)
          S.data[c.base] = d
        } catch (e) { S.data[c.base] = { error: e.message } }
      }))
      renderSoft()
    }
  } catch (e) {
    S.err = 'Binance не відповідає з цього телефона (' + e.message + '). Перевірте інтернет; якщо не допоможе — Binance Futures може бути недоступний у вашій мережі.'
  }
  S.loading = false
  S.updated = Date.now()
  renderSoft()
}
// не перемальовуємо екран, поки людина вводить ціну чи маржу (інакше губиться введене й «стрибає» кнопка)
function renderSoft() {
  const a = document.activeElement
  if (a && (a.tagName === 'INPUT' || a.tagName === 'SELECT')) { S.dirty = true; return }
  if (S.route.view !== 'list' && S.lastTap && Date.now() - S.lastTap < 1500) { S.dirty = true; return }
  render()
}
function scheduleRefresh() {
  // одразу після закриття кожної 5-хвилинної свічки (+4 с, щоб Binance встиг її віддати)
  const wait = BAR - (Date.now() % BAR) + 4000
  setTimeout(async () => { await refresh(); scheduleRefresh() }, wait)
}

// ---------------------------------------------------------------- форматування
function fmtP(x) {
  if (x == null || !isFinite(x)) return '—'
  const d = x >= 1000 ? 1 : x >= 100 ? 2 : x >= 1 ? 3 : x >= 0.01 ? 5 : 7
  return x.toLocaleString('uk-UA', { minimumFractionDigits: d, maximumFractionDigits: d })
}
const pct = (x, d = 0) => (x * 100).toFixed(d) + '%'
/** Ріст : падіння у пропорції (разом 100%) — серед випадків, коли ціна дійде до однієї з меж. */
const split = (f) => { if (f.signal != null) return { up: f.p_up, down: f.p_down }; const s = f.p_up + f.p_down; return s > 0 ? { up: f.p_up / s, down: f.p_down / s } : { up: 0.5, down: 0.5 } }
const sgnPct = (x, d = 2) => (x > 0 ? '+' : '') + x.toFixed(d) + '%'
function fmtDate(x) {
  const d = typeof x === 'number' ? new Date(x < 1e12 ? x * 1000 : x) : new Date(x)
  return isNaN(d) ? String(x) : d.toLocaleDateString('uk-UA')
}
const hhmm = (t) => new Date(t).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' })
const NO_DIR_P = 0.55
const noDir = (f) => f && f.direction && (f.signal != null ? f.signal === 'NONE' : f.p_dir < NO_DIR_P)
const noDirTxt = (f) => (f && f.signal != null ? 'сигналу немає' : 'напрямку немає')
const c2probs = (f) => `▲${Math.round(f.p_up * 100)} ▼${Math.round(f.p_down * 100)} ↔${Math.round(f.p_flat * 100)}`
const rangeW = (f) => f && f.range ? (f.range.low_pct + f.range.high_pct) / 2 : null
function stars(level) {
  const n = { low: 1, medium: 2, high: 3 }[level]
  if (!n) return '<span class="stars none">—</span>'
  return `<span class="stars s${n}" aria-label="${n} з 3">${[1, 2, 3].map((i) => `<i class="${i <= n ? 'on' : ''}">★</i>`).join('')}</span>`
}

// ---------------------------------------------------------------- екрани
// ---------------------------------------------------------------- спільні елементи екранів
const MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="8 12 86 86"><defs>
<linearGradient id="csr" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff8b9c"/><stop offset=".5" stop-color="#e5465f"/><stop offset="1" stop-color="#a0233a"/></linearGradient>
<linearGradient id="csr2" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f2a3b0"/><stop offset="1" stop-color="#c63a52"/></linearGradient>
<linearGradient id="csg" gradientUnits="userSpaceOnUse" x1="44.05" y1="81.31" x2="69.41" y2="36.86">
  <stop offset="0" stop-color="#a6f0cb" stop-opacity=".35"/><stop offset=".3" stop-color="#3fd58c" stop-opacity=".6"/>
  <stop offset=".45" stop-color="#2fcf82"/><stop offset="1" stop-color="#34db8b"/></linearGradient>
<linearGradient id="csh" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#22c776"/><stop offset="1" stop-color="#5cf0a6"/></linearGradient>
<filter id="csb" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="2.4"/></filter>
</defs>
<g opacity="0.55" filter="url(#csb)"><polygon points="44.05,81.31 69.41,36.86 78.56,43.40 55.56,82.35" fill="#2fe08a"/><polygon points="61.31,32.42 85.88,22.61 85.36,42.88" fill="#2fe08a"/></g>
<polygon points="16.29,36.89 31.72,36.89 47.41,60.68 36.95,71.53" fill="#000" opacity=".45"/>
<polygon points="15.29,35.29 30.72,35.29 46.41,59.08 35.95,69.93" fill="url(#csr)"/>
<polygon points="15.29,35.29 30.72,35.29 32.02,37.49 16.59,37.49" fill="#fff" opacity=".35"/>
<polygon points="37.52,71.90 48.24,60.92 51.90,69.02 44.58,82.61" fill="url(#csr2)"/>
<path d="M44.05 81.31 L69.41 36.86 L78.56 43.40 L56.16 80.75 Q55.56 82.35 53.56 82.35 Z" fill="url(#csg)"/>
<path d="M54.36 82.55 Q56.16 82.75 56.56 80.95" fill="none" stroke="#7fe8b4" stroke-opacity=".5" stroke-width=".8"/>
<polygon points="53.99,66.01 71.24,38.95 74.12,41.83 57.39,69.28" fill="#0b3d27" opacity=".25"/>
<polygon points="61.31,32.42 85.88,22.61 85.36,42.88" fill="url(#csh)"/>
<line x1="44.05" y1="81.31" x2="69.41" y2="36.86" stroke="#eafff4" stroke-opacity=".45" stroke-width=".7"/></svg>`
function header() {
  const st = S.err ? 'err' : S.loading ? 'busy' : 'ok'
  const when = S.updated ? hhmm(S.updated) : '…'
  return `<header class="top">
    <a class="brand" href="#/" aria-label="Crypto Signs, на головну"><span class="badge">${MARK}</span>
      <span class="bt"><b>Crypto</b><b>Signs</b></span></a>
    <span class="top-r">
      <button class="iconbtn" id="search-open" aria-label="Пошук монети"><svg viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21"/></svg></button>
      <button class="sync ${st}" id="refresh" aria-label="Оновити дані"><i></i>${S.loading ? 'оновлення…' : when}</button>
    </span>
  </header>`
}
function bottomNav() {
  const v = S.route.view, b = S.route.base || S.lastBase
  const item = (href, key, label, icon) => `<a href="${href}" class="${v === key ? 'on' : ''}" ${v === key ? 'aria-current="page"' : ''}>${icon}<span>${label}</span></a>`
  return `<nav class="bnav" aria-label="Розділи">
    ${item('#/', 'list', 'Прогноз', '<svg viewBox="0 0 24 24"><path d="M4 18h16M4 12h10M4 6h16"/></svg>')}
    ${item('#/c/' + b, 'coin', 'Графік', '<svg viewBox="0 0 24 24"><path d="M4 19l5-6 4 3 7-9"/></svg>')}
    ${item('#/sim/' + b, 'sim', 'Моделювання', '<svg viewBox="0 0 24 24"><path d="M7 4v16M7 8h-2v6h2M17 4v16M17 10h-2v4h2"/></svg>')}
    ${item('#/j', 'journal', 'Журнал', '<svg viewBox="0 0 24 24"><path d="M6 3h12v18H6zM9 8h6M9 12h6M9 16h4"/></svg>')}
  </nav>`
}
function horizonBar() {
  return `<nav class="hz" aria-label="Горизонт прогнозу">${HORIZONS.map((h) =>
    `<button class="${h === S.horizon ? 'on' : ''}" data-h="${h}" ${S.ver && S.ver.models && !S.ver.models[h] && !S.ver.forecasts ? 'disabled' : ''}>${H_LABEL[h]}</button>`).join('')}</nav>`
}
function coinChips(base, view) {
  const coins = allCoins()
  if (!coins.find((c) => c.base === base)) coins.unshift({ base })
  return `<nav class="chips-row" aria-label="Монета">${coins.map((c) =>
    `<a href="#/${view}/${c.base}" class="${c.base === base ? 'on' : ''}">${c.pinned ? '<i class="pin">★</i>' : ''}${esc(c.base)}</a>`).join('')}</nav>`
}
function tfBar() {
  return `<nav class="tfs" aria-label="Таймфрейм графіка">${TFS.map(([k]) => `<button class="${k === S.tf ? 'on' : ''}" data-tf="${k}">${k}</button>`).join('')}
    <span class="sp"></span>
    <button class="tog fcbtn ${S.showFc ? 'on' : ''}" data-tog="fc" aria-pressed="${S.showFc}">Прогноз</button></nav>`
}
const TOOLS = [['lv', 'Рівні'], ['ema', 'EMA'], ['bb', 'BB'], ['vwap', 'VWAP'], ['vol', 'Обсяг'], ['rsi', 'RSI'], ['macd', 'MACD']]
function chartBlock(cls = '') {
  return `<div class="chart-wrap ${cls}">
    <div id="chart" class="chart"></div>
    ${S.tools.vol ? '<div class="pane"><span>Обсяг</span><div id="pane-vol"></div></div>' : ''}
    ${S.tools.rsi ? '<div class="pane"><span>RSI 14</span><div id="pane-rsi"></div></div>' : ''}
    ${S.tools.macd ? '<div class="pane"><span>MACD</span><div id="pane-macd"></div></div>' : ''}
  </div>
  <nav class="tools" aria-label="Інструменти графіка">${TOOLS.map(([k, l]) =>
    `<button class="${S.tools[k] ? 'on' : ''}" data-tool="${k}" aria-pressed="${!!S.tools[k]}">${l}</button>`).join('')}</nav>`
}
function fcCell(f) {
  if (!f) return '<span class="muted small">…</span>'
  if (!f.direction) return `<span class="muted small" title="${esc(f.reason || '')}">немає</span>`
  if (noDir(f)) return f.signal != null
    ? `<span class="dir flat">↕ сигналу немає <small class="muted">${c2probs(f)}</small></span>${stars(f.confidence.level)}`
    : `<span class="dir flat">↕ напрямку немає${rangeW(f) != null ? ` <b>±${rangeW(f).toFixed(2)}%</b>` : ''}</span>${stars(f.confidence.level)}`
  const up = f.direction === 'LONG'
  return `<span class="dir ${up ? 'up' : 'down'}">${up ? '▲ ріст' : '▼ падіння'} <b>${pct(f.p_dir)}</b></span>${stars(f.confidence.level)}`
}
function starBtn(base) {
  const c = allCoins().find((x) => x.base === base)
  const on = c && c.pinned
  return `<button class="star ${on ? 'on' : ''}" data-pin="${esc(base)}" aria-pressed="${!!on}" aria-label="${on ? 'Відкріпити' : 'Закріпити'} ${esc(base)}">${on ? '★' : '☆'}</button>`
}
function priceHead(base, d) {
  const c = allCoins().find((x) => x.base === base) || { name: '' }
  const last = d && d.bars ? d.bars[d.bars.length - 1].c : null
  return `<div class="coinhead">
    ${starBtn(base)}
    <h1>${esc(base)}<small>${esc(c.name && c.name !== base ? c.name : 'ф\'ючерс USDT')}</small></h1>
    <span class="num big"><span id="px">${fmtP(last)}</span>${d && d.chg24 != null ? `<small class="${d.chg24 >= 0 ? 'up' : 'down'}">${sgnPct(d.chg24)} за добу</small>` : ''}</span>
  </div>`
}

// ---------------------------------------------------------------- пошук монети (у всіх трьох розділах)
async function loadSymbols() {
  if (S.search.list && Date.now() - S.search.at < 60000) return
  try {
    const rows = await getJSON(`${FAPI}/fapi/v1/ticker/24hr`, null, 20000)
    S.search.list = rows.filter((r) => /^[A-Z0-9]+USDT$/.test(r.symbol))
      .map((r) => ({ base: r.symbol.replace(/USDT$/, ''), price: +r.lastPrice, chg: +r.priceChangePercent, qv: +r.quoteVolume }))
      .sort((a, b) => b.qv - a.qv)
    S.search.at = Date.now()
  } catch (e) { S.search.err = 'Не вдалося отримати список монет: ' + e.message }
}
function searchResults() {
  const q = S.search.q.trim().toUpperCase()
  const list = S.search.list || []
  const res = (q ? list.filter((r) => r.base.includes(q)).sort((a, b) => (b.base.startsWith(q) - a.base.startsWith(q)) || b.qv - a.qv) : list).slice(0, 60)
  if (!S.search.list) return `<p class="muted pad">${esc(S.search.err || 'Завантажую список ф\'ючерсів Binance…')}</p>`
  if (!res.length) return `<p class="muted pad">Нічого не знайдено за «${esc(q)}».</p>`
  const view = S.route.view === 'sim' ? 'sim' : 'c'
  return `<ul class="sres">${res.map((r) => `<li>
      ${starBtn(r.base)}
      <a href="#/${view}/${r.base}" data-close-search="1"><b>${esc(r.base)}</b><span class="num">${fmtP(r.price)}</span><small class="${r.chg >= 0 ? 'up' : 'down'}">${sgnPct(r.chg)}</small></a>
    </li>`).join('')}</ul>`
}
function searchOverlay() {
  if (!S.search.open) return ''
  return `<div class="search" role="dialog" aria-label="Пошук монети">
    <div class="search-top"><input id="search-q" type="search" inputmode="search" autocomplete="off" placeholder="Назва монети, напр. BTC" value="${esc(S.search.q)}">
      <button class="linkbtn" id="search-close">Закрити</button></div>
    <div id="search-res">${searchResults()}</div>
  </div>`
}

// ---------------------------------------------------------------- 1. головна: загальний прогноз
const STARS_N = { low: 1, medium: 2, high: 3 }
const SORTS = { coin: 'Монета', mcap: 'Капіт.', price: 'Ціна', fc: 'Прогноз' }
const FILTERS = [['all', 'Усі'], ['pinned', '★ Закріплені'], ['stars2', 'Від ★★'], ['up', '▲ Ріст'], ['down', '▼ Падіння']]
function fmtCap(x) {
  if (!(x > 0)) return '—'
  const f = (v, u) => `${v.toLocaleString('uk-UA', { maximumFractionDigits: v < 10 ? 1 : 0 })} ${u}`
  if (x >= 1e12) return f(x / 1e12, 'трлн')
  if (x >= 1e9) return f(x / 1e9, 'млрд')
  if (x >= 1e6) return f(x / 1e6, 'млн')
  return f(x / 1e3, 'тис')
}
function coinMcap(c) { return c.mcap || (S.cfg.mcaps || {})[c.base] || null }
function fcScore(f) {
  if (!f || !f.direction) return -1
  return (STARS_N[f.confidence.level] || 0) * 10 + f.p_dir
}
function listView() {
  const sort = S.listSort, filt = S.listFilter
  let coins = allCoins().map((c) => {
    const d = S.data[c.base]
    return { c, d, f: d && d.fc ? d.fc[S.horizon] : null, mcap: coinMcap(c) }
  })
  coins = coins.filter(({ c, f }) => filt === 'all' || (filt === 'pinned' && c.pinned) ||
    (filt === 'stars2' && f && f.direction && (STARS_N[f.confidence.level] || 0) >= 2) ||
    (filt === 'up' && f && f.direction === 'LONG' && !noDir(f)) || (filt === 'down' && f && f.direction === 'SHORT' && !noDir(f)))
  const val = {
    coin: (x) => x.c.base, mcap: (x) => x.mcap || 0,
    price: (x) => (x.d && x.d.chg24 != null ? x.d.chg24 : -1e9), fc: (x) => fcScore(x.f),
  }[sort.key]
  // закріплені завжди вгорі, далі — за вибраною колонкою
  coins.sort((x, y) => (y.c.pinned - x.c.pinned) || (sort.key === 'coin'
    ? sort.dir * String(val(x)).localeCompare(String(val(y))) : sort.dir * (val(x) - val(y))))
  const rows = coins.map(({ c, d, f, mcap }) => {
    const last = d && d.bars ? d.bars[d.bars.length - 1].c : null
    return `<div class="row">
      ${starBtn(c.base)}
      <a class="row-link" href="#/c/${c.base}">
      <span class="coin"><b>${esc(c.base)}</b>${c.strong ? '<small class="hot" title="На ПК зараз ★★★ (висока впевненість)">★★★ ПК</small>' : ''}<small>${esc(c.name && c.name !== c.base ? c.name : '')}</small></span>
      <span class="cap num">${fmtCap(mcap)}</span>
      <span class="px num">${d && d.error ? '<span class="down small">помилка</span>' : fmtP(last)}
        ${d && d.chg24 != null ? `<small class="${d.chg24 >= 0 ? 'up' : 'down'}">${sgnPct(d.chg24)}</small>` : ''}</span>
      <span class="fc">${fcCell(f)}</span>
    </a></div>`
  }).join('')
  const th = (k, cls = '') => `<button class="th ${cls} ${sort.key === k ? 'on' : ''}" data-sort="${k}" aria-label="Сортувати за: ${SORTS[k]}">${SORTS[k]}${sort.key === k ? (sort.dir < 0 ? ' ↓' : ' ↑') : ''}</button>`
  return `${header()}${horizonBar()}
    ${S.err ? `<p class="alert">${esc(S.err)}</p>` : ''}
    <div class="thead">
      <span></span>${th('coin', 'l')}${th('mcap')}${th('price')}
      <span></span>${th('fc', 'l fcth')}
      <button class="th filt ${filt !== 'all' || S.showFilters ? 'on' : ''}" id="filters" aria-label="Фільтр${filt !== 'all' ? ' (увімкнено)' : ''}" aria-expanded="${!!S.showFilters}"><svg viewBox="0 0 24 24"><path d="M4 5h16l-6 7.5V19l-4 1.5v-8z"/></svg>${filt !== 'all' ? '<i></i>' : ''}</button>
    </div>
    ${S.showFilters ? `<nav class="filters" aria-label="Фільтр монет">${FILTERS.map(([k, l]) => `<button class="${filt === k ? 'on' : ''}" data-filter="${k}">${l}</button>`).join('')}</nav>` : ''}
    <main class="list">${rows || '<p class="muted pad">За цим фільтром монет немає.</p>'}</main>
    <p class="hint muted small">★ — закріплені монети (з ПК і з телефона), вони завжди вгорі. Інші монети — через пошук угорі.</p>
    ${footer()}`
}
function footer() {
  const mv = S.ver && S.ver.models ? Object.entries(S.ver.models) : []
  const m = mv.find(([h]) => h === S.horizon)
  return `<footer class="foot">
    <p>Лише для тестів, не фінансова порада. Ціни бере сам телефон з Binance Futures, прогноз рахує та сама модель, що й на ПК.</p>
    <p class="muted">Впевненість тут спрощена: без новин, настрою і старших таймфреймів, які є лише на ПК.
    ${m ? `Модель ${H_LABEL[S.horizon]}: ${STATUS_UA[m[1].status] || m[1].status}${m[1].trained_at ? ', навчена ' + fmtDate(m[1].trained_at) : ''}.` : ''}
    ${S.ver ? ` Синхронізовано з ПК ${new Date(S.ver.published_at * 1000).toLocaleString('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}.` : ' Немає зв\'язку з ПК — використано типові монети.'}</p>
  </footer>`
}

// ---------------------------------------------------------------- 2. графік з прогнозом
function coinView(base) {
  const d = S.data[base]
  const h = TF_HORIZON[S.tf]
  const f = d && d.fc ? d.fc[h] : null
  return `${header()}${coinChips(base, 'c')}
  ${priceHead(base, d)}
  ${tfBar()}
  ${chartBlock()}
  ${d && d.error ? `<p class="alert">Не вдалося завантажити ${esc(base)}: ${esc(d.error)}</p>` : ''}
  ${S.showFc ? fcPanel(f, h) : ''}
  ${d && d.lv ? levelsPanel(d.lv) : ''}
  <a class="btn wide" href="#/sim/${base}">Моделювання ${esc(base)}</a>
  ${footer()}`
}
function fcPanel(f, h, price) {
  if (!f) return `<section class="card"><p class="muted">Рахую прогноз…</p></section>`
  if (!f.direction) return `<section class="card"><h2>Прогноз на ${H_LABEL[h]}</h2><p class="muted">${esc(f.reason)}</p></section>`
  const up = f.direction === 'LONG'
  const rng = f.move_pct
  const votes = (f.votes || []).filter((v) => v.vote !== 0)
  return `<section class="card fc-card">
    <div class="fc-top"><h2>Прогноз на ${H_LABEL[h]}</h2>${stars(f.confidence.level)}</div>
    ${noDir(f) && f.signal != null ? `<p class="fc-dir flat">↕ Сигналу немає</p>
    <p class="small muted">${esc(f.signal_reason || '')}. Ймовірності: ▲ LONG ${pct(f.p_up)} · ▼ SHORT ${pct(f.p_down)} · ↔ без руху ${pct(f.p_flat)}. Сигнал з'являється від 65% і лише якщо на історії такі прогнози справджувались.</p>`
    : noDir(f) ? `<p class="fc-dir flat">↕ Напрямку немає</p>
    <p class="small muted">Ріст і падіння майже рівноймовірні (${pct(split(f).up)} : ${pct(split(f).down)}) — це як підкинути монетку. Модель тут нічого не знає про напрям, тому зірок немає. Корисне — діапазон нижче: куди ціна найімовірніше дійде і з яким шансом.</p>`
    : `<p class="fc-dir ${up ? 'up' : 'down'}">${up ? '▲ Ймовірніше ріст' : '▼ Ймовірніше падіння'} <b>${pct(f.p_dir)}</b></p>`}
    <div class="pbar" role="img" aria-label="падіння ${pct(split(f).down)}, ріст ${pct(split(f).up)}">
      <i class="d" style="flex:${split(f).down}"></i><i class="u" style="flex:${split(f).up}"></i></div>
    <div class="plab small"><span class="down">падіння ${pct(split(f).down)}</span><span class="up">ріст ${pct(split(f).up)}</span></div>
    <p class="small muted">Співвідношення — якщо ціна за ${H_LABEL[h]} дійде до однієї з меж. Імовірність, що не дійде до жодної: ${pct(f.p_flat)}.</p>
    <dl class="kv">
      <dt>Межа росту</dt><dd class="num up">${fmtP(f.up_price)} <small>+${(f.barrier * 100).toFixed(2)}%</small></dd>
      <dt>Межа падіння</dt><dd class="num down">${fmtP(f.down_price)} <small>−${(f.barrier * 100).toFixed(2)}%</small></dd>
      ${rng ? `<dt>Типовий хід</dt><dd class="num">${sgnPct(Math.min(rng.low, rng.high))} … ${sgnPct(Math.max(rng.low, rng.high))}</dd>` : ''}
      <dt>Діє до</dt><dd class="num">${hhmm(f.valid_until)}</dd>
    </dl>
    ${f.range ? `<div class="range-block">
      <div class="range-head"><b>Діапазон за ${H_LABEL[h]}</b><small class="muted">імовірність ~80%</small></div>
      <div class="range-bar num"><span class="down">${fmtP(f.range.low)} <small>−${f.range.low_pct.toFixed(2)}%</small></span>
        <span class="up">${fmtP(f.range.high)} <small>+${f.range.high_pct.toFixed(2)}%</small></span></div>
      <p class="small muted">Величину руху модель прогнозує значно точніше за напрям — перевірено на 95 днях історії.</p>
      <dl class="kv small"><dt>Шанс дійти до межі росту</dt><dd class="num up">${pct(f.range.touch_up_barrier)}</dd>
        <dt>Шанс дійти до межі падіння</dt><dd class="num down">${pct(f.range.touch_down_barrier)}</dd></dl>
    </div>` : ''}
    <p class="small ${f.trade_signal ? 'up' : 'muted'}">${f.trade_signal
      ? `Угода в цьому напрямку статистично окупається: очікувана вигода після комісій ${sgnPct(f.ev_net * 100)}.`
      : `Після комісій і проковзування очікувана вигода ${sgnPct(f.ev_net * 100)} — напрямок оцінено, але для угоди перевага замала.`}</p>
    ${f.strength === 'weak' ? '<p class="small warn">Ймовірності росту й падіння майже рівні — напрямок дуже слабкий.</p>' : ''}
    ${votes.length ? `<ul class="votes small">${votes.map((v) => `<li><span>${esc(v.name)}</span><b class="${v.vote > 0 ? 'up' : 'down'}">${v.vote > 0 ? 'за ріст' : 'за падіння'}</b></li>`).join('')}</ul>` : ''}
    ${(f.notes || []).map((n) => `<p class="small muted">${esc(n)}</p>`).join('')}
    <p class="small muted">${f.pc ? `Прогноз з ПК, нове ядро (оновлено ${new Date(f.pc_at).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' })}).` : `Модель: ${STATUS_UA[f.status] || f.status}. Впевненість спрощена (оцінка ${f.confidence.score}).`}</p>
  </section>`
}
function levelsPanel(lv) {
  const li = (x, cls) => `<li><span class="num ${cls}">${fmtP(x.price)}</span><small>${sgnPct(x.dist_pct)}</small></li>`
  return `<section class="card"><h2>Рівні (5m)</h2><div class="lv">
    <div><h3>Опір</h3><ul>${lv.resistance.map((x) => li(x, 'down')).join('') || '<li class="muted">—</li>'}</ul></div>
    <div><h3>Підтримка</h3><ul>${lv.support.map((x) => li(x, 'up')).join('') || '<li class="muted">—</li>'}</ul></div></div></section>`
}

// ---------------------------------------------------------------- графік

// ---------------------------------------------------------------- 3. кабінет моделювання (ф'ючерси)
function simView(base) {
  const d = S.data[base]
  const h = TF_HORIZON[S.tf]
  const f = d && d.fc ? d.fc[h] : null
  return `${header()}${coinChips(base, 'sim')}
  ${priceHead(base, d)}
  ${tfBar()}
  ${chartBlock('sim-chart')}
  ${S.showFc ? fcStrip(f, h) : ''}
  ${orderForm(base, f)}
  <section class="card" id="positions">${positionsHtml()}</section>
  <section class="card" id="history">${historyHtml()}</section>
  <p class="foot muted">Віртуальний рахунок зберігається лише в цьому браузері. Правила як на ПК: комісія 0,05% (ліміт 0,02%), проковзування 0,01%, funding кожні 8 год. Стоп, тейк і ліквідація перевіряються по хвилинних свічках, навіть якщо телефон «спав».
  <button class="linkbtn" id="sim-reset">Почати з 1000 USDT заново</button></p>`
}
function fcStrip(f, h) {
  if (!f) return `<p class="fc-strip muted">Рахую прогноз…</p>`
  if (!f.direction) return `<p class="fc-strip muted">Прогноз на ${H_LABEL[h]}: ${esc(f.reason)}</p>`
  const up = f.direction === 'LONG'
  return `<div class="fc-strip">
    <span>Прогноз ${H_LABEL[h]}: ${noDir(f) ? `<b class="flat">↕ ${noDirTxt(f)}</b>` : `<b class="${up ? 'up' : 'down'}">${up ? '▲ ріст' : '▼ падіння'} ${pct(f.p_dir)}</b>`} ${stars(f.confidence.level)}</span>
    <span class="small muted num">${f.range ? `діапазон 80%: ${fmtP(f.range.low)} – ${fmtP(f.range.high)}` : `межі ${fmtP(f.down_price)} – ${fmtP(f.up_price)}`}</span>
  </div>`
}
function orderForm(base, f) {
  const F = S.form
  const lim = F.type === 'limit'
  return `<section class="card order" aria-label="Нова угода">
    <div class="ls"><button data-side="LONG" class="${F.side === 'LONG' ? 'on up' : ''}">▲ LONG</button><button data-side="SHORT" class="${F.side === 'SHORT' ? 'on down' : ''}">▼ SHORT</button></div>
    <div class="seg"><button data-otype="market" class="${!lim ? 'on' : ''}">Ринковий</button><button data-otype="limit" class="${lim ? 'on' : ''}">Лімітний</button></div>
    ${lim ? `<label class="fld">Ціна ліміту<span class="fld-row"><input inputmode="decimal" data-f="limit" value="${esc(F.limit)}" placeholder="ціна"><button class="pick ${S.armed === 'limit' ? 'on' : ''}" data-arm="limit" aria-label="Вибрати на графіку">⌖</button></span></label>` : ''}
    <label class="fld">Маржа, USDT <small class="muted">доступно <span id="avail">${S.sim.balance.toFixed(2)}</span></small>
      <input inputmode="decimal" data-f="margin" value="${esc(F.margin)}">
      <span class="chips">${[10, 25, 50, 100].map((p) => `<button data-mpct="${p}">${p}%</button>`).join('')}</span></label>
    <label class="fld">Плече: <b id="levv">${F.lev}x</b><input type="range" min="1" max="50" data-f="lev" value="${F.lev}"></label>
    <label class="fld">Стоп-лос <small class="down" id="slp"></small><span class="fld-row"><input inputmode="decimal" data-f="sl" value="${esc(F.sl)}" placeholder="ціна"><button class="pick ${S.armed === 'sl' ? 'on' : ''}" data-arm="sl" aria-label="Вибрати стоп на графіку">⌖</button></span>
      <span class="chips">${[0.5, 1, 2, 3].map((p) => `<button data-q="sl" data-p="${p}">−${p}%</button>`).join('')}</span></label>
    <label class="fld">Тейк-профіт <small class="up" id="tpp"></small><span class="fld-row"><input inputmode="decimal" data-f="tp" value="${esc(F.tp)}" placeholder="ціна"><button class="pick ${S.armed === 'tp' ? 'on' : ''}" data-arm="tp" aria-label="Вибрати тейк на графіку">⌖</button></span>
      <span class="chips">${[0.5, 1, 2, 5].map((p) => `<button data-q="tp" data-p="${p}">+${p}%</button>`).join('')}</span></label>
    ${f && f.direction ? `<button class="linkbtn" id="from-fc">Стоп і тейк за межами прогнозу (${f.direction === 'LONG' ? 'лонг' : 'шорт'})</button>` : ''}
    ${S.armed ? `<p class="small warn">Торкнись графіка, щоб вибрати ціну.</p>` : ''}
    <dl class="sum small" id="sum"></dl>
    <p class="small down" id="ord-err" role="alert">${esc(S.ordErr || '')}</p>
    <button class="btn trade ${F.side === 'LONG' ? 'long' : 'short'}" id="submit">${F.side === 'LONG' ? 'Купити / LONG' : 'Продати / SHORT'} ${esc(base)}</button>
  </section>`
}
function curMark(base) {
  const d = S.data[base]
  return d && d.bars ? d.bars[d.bars.length - 1].c : null
}
function updateSummary() {
  const el = $('#sum')
  if (!el) return
  const F = S.form, base = S.route.base, mark = curMark(base)
  const ref = F.type === 'limit' && +F.limit > 0 ? +F.limit : mark
  const notional = (+F.margin || 0) * F.lev
  const qty = ref ? notional / ref : 0
  const fee = notional * (F.type === 'limit' ? sim.MAKER : sim.TAKER)
  const sgn = F.side === 'LONG' ? 1 : -1
  const risk = +F.sl > 0 && ref ? sgn * (+F.sl - ref) * qty : null
  const reward = +F.tp > 0 && ref ? sgn * (+F.tp - ref) * qty : null
  const pctOf = (p) => (+p > 0 && ref ? sgnPct((+p / ref - 1) * 100) : '')
  $('#slp').textContent = pctOf(F.sl); $('#tpp').textContent = pctOf(F.tp)
  el.innerHTML = `<div><dt>Обсяг позиції</dt><dd class="num">${notional.toFixed(2)} USDT</dd></div>
    <div><dt>Ціна ліквідації</dt><dd class="num warn">${ref ? fmtP(sim.liqPrice(F.side, ref, F.lev)) : '—'}</dd></div>
    <div><dt>Комісія входу</dt><dd class="num">${fee.toFixed(3)} USDT</dd></div>
    ${risk != null ? `<div><dt>Ризик до стопу</dt><dd class="num down">${risk.toFixed(2)} USDT</dd></div>` : ''}
    ${reward != null ? `<div><dt>Ціль до тейку</dt><dd class="num up">+${reward.toFixed(2)} USDT</dd></div>` : ''}
    ${risk && reward ? `<div><dt>Ризик / прибуток</dt><dd class="num">1 : ${Math.abs(reward / risk).toFixed(2)}</dd></div>` : ''}
    ${touchRows(base, F)}`
}
function touchRows(base, F) {
  const d = S.data[base], h = TF_HORIZON[S.tf]
  const f = d && d.fc ? d.fc[h] : null
  const rp = f && f.range ? f.range.params : null
  const price = curMark(base)
  if (!rp || !price) return ''
  let out = ''
  if (+F.tp > 0) out += `<div><dt>Шанс дійти до тейку за ${H_LABEL[h]}</dt><dd class="num up">${pct(touchProb(rp, price, +F.tp))}</dd></div>`
  if (+F.sl > 0) out += `<div><dt>Шанс дійти до стопу за ${H_LABEL[h]}</dt><dd class="num down">${pct(touchProb(rp, price, +F.sl))}</dd></div>`
  return out
}
function positionsHtml() {
  const act = S.sim.positions.filter((p) => p.status === 'open' || p.status === 'pending')
  const used = act.reduce((a, p) => a + p.margin, 0)
  const rows = act.map((p) => {
    const base = p.symbol.replace(/USDT$/, '')
    const mark = S.marks[p.symbol] || p.lastMark
    const u = sim.unrealized(p, mark)
    return `<li class="pos">
      <div class="pos-top"><a href="#/sim/${base}"><b>${esc(base)}</b></a> <span class="${p.side === 'LONG' ? 'up' : 'down'}">${p.side} ${p.lev}x</span>
        ${p.status === 'pending' ? '<span class="muted small">ліміт очікує</span>' : `<b class="num ${u && u.pnl >= 0 ? 'up' : 'down'}" id="pnl-${p.id}">${u ? (u.pnl >= 0 ? '+' : '') + u.pnl.toFixed(2) + ' USDT (' + sgnPct(u.roi, 1) + ')' : '…'}</b>`}</div>
      <dl class="pos-kv small num">
        <div><dt>${p.status === 'pending' ? 'Ліміт' : 'Вхід'}</dt><dd>${fmtP(p.entry || p.limit)}</dd></div>
        <div><dt>Mark-ціна</dt><dd id="mk-${p.id}">${fmtP(mark)}</dd></div>
        <div><dt>Маржа</dt><dd>${p.margin.toFixed(2)}</dd></div>
        <div><dt>Стоп</dt><dd class="down">${p.sl ? fmtP(p.sl) : '—'}</dd></div>
        <div><dt>Тейк</dt><dd class="up">${p.tp ? fmtP(p.tp) : '—'}</dd></div>
        <div><dt>Ліквідація</dt><dd class="warn">${p.liq ? fmtP(p.liq) : '—'}</dd></div>
      </dl>
      <div class="pos-act"><button data-edit="sl" data-id="${p.id}">Стоп</button><button data-edit="tp" data-id="${p.id}">Тейк</button>
        <button data-close="${p.id}" class="danger">${p.status === 'pending' ? 'Скасувати' : 'Закрити'}</button></div>
    </li>`
  }).join('')
  return `<h2>Відкриті позиції <small class="muted">баланс ${S.sim.balance.toFixed(2)} USDT${used ? `, у позиціях ${used.toFixed(2)}` : ''}</small></h2>
    ${rows ? `<ul class="plist">${rows}</ul>` : '<p class="muted small">Відкритих позицій немає.</p>'}`
}
function historyHtml() {
  const done = S.sim.positions.filter((p) => p.status === 'closed')
  if (!done.length) return '<h2>Історія</h2><p class="muted small">Тут з\'являться закриті угоди.</p>'
  const tot = done.reduce((a, p) => a + p.pnl, 0), wins = done.filter((p) => p.pnl > 0).length
  return `<h2>Історія <small class="muted">${done.length} угод, у плюсі ${wins}, разом <span class="${tot >= 0 ? 'up' : 'down'}">${tot >= 0 ? '+' : ''}${tot.toFixed(2)} USDT</span></small></h2>
    <ul class="hist small">${done.slice(0, 30).map((p) => `<li><span><b>${esc(p.symbol.replace(/USDT$/, ''))}</b> <span class="${p.side === 'LONG' ? 'up' : 'down'}">${p.side} ${p.lev}x</span> <span class="muted">${esc(p.reason)}, ${hhmm(p.closed)}</span></span>
      <b class="num ${p.pnl >= 0 ? 'up' : 'down'}">${p.pnl >= 0 ? '+' : ''}${p.pnl.toFixed(2)}</b></li>`).join('')}</ul>`
}
async function closePosition(p) {
  // закриваємо за свіжою mark-ціною Binance (як у позиціях на біржі), а не за збереженою
  let mark = null
  if (p.status === 'open') {
    try { mark = +(await getJSON(`${FAPI}/fapi/v1/premiumIndex?symbol=${p.symbol}`, null, 8000)).markPrice } catch (e) { /* нижче — запасний варіант */ }
    if (!(mark > 0)) mark = S.marks[p.symbol] || p.lastMark
    if (!(mark > 0)) { toast('Немає ціни від Binance — перевір інтернет і спробуй ще раз'); render(); return }
    S.marks[p.symbol] = mark
  }
  sim.close(S.sim, p, 'вручну', mark)
  if (p.status === 'closed') toast(`${p.symbol.replace(/USDT$/, '')}: закрито за ${fmtP(p.exit)}, ${p.pnl >= 0 ? '+' : ''}${p.pnl.toFixed(2)} USDT`)
  else if (p.status === 'cancelled') toast('Ордер скасовано')
  render()
}
function toast(msg) {
  let t = $('#toast')
  if (!t) { t = document.createElement('div'); t.id = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t) }
  t.textContent = msg; t.className = 'show'
  clearTimeout(toast._h); toast._h = setTimeout(() => { t.className = '' }, 4000)
}
async function simCheck() {
  const ev = await sim.check(S.sim)
  if (ev.length) { ev.forEach(toast); if (S.route.view === 'sim') render() }
}

// ---------------------------------------------------------------- графік
let chartLib = null
function loadChartLib() {
  if (chartLib) return chartLib
  chartLib = new Promise((res, rej) => {
    const s = document.createElement('script')
    s.src = 'https://cdn.jsdelivr.net/npm/lightweight-charts@4.2.0/dist/lightweight-charts.standalone.production.js'
    s.onload = () => res(window.LightweightCharts)
    s.onerror = () => { chartLib = null; rej(new Error('бібліотека графіка не завантажилась — перевір інтернет')) }
    document.head.appendChild(s)
  })
  return chartLib
}
const CHART_OPTS = {
  autoSize: true, layout: { background: { color: '#141c25' }, textColor: '#8596a8', fontSize: 11 },
  grid: { vertLines: { color: '#1c2733' }, horzLines: { color: '#1c2733' } },
  rightPriceScale: { borderColor: '#273443', minimumWidth: 64 }, timeScale: { borderColor: '#273443', timeVisible: true, rightOffset: 4 },
  localization: { locale: 'uk-UA' }, crosshair: { mode: 0 },
}
async function drawChart(base, mode) {
  const el = $('#chart')
  const d = S.data[base]
  if (!el) return
  if (!d || !d.bars) { el.innerHTML = '<p class="muted pad">Завантажую свічки…</p>'; return }
  let LW
  try { LW = await loadChartLib() } catch (e) { el.innerHTML = `<p class="muted pad">${esc(e.message)}</p>`; return }
  if ($('#chart') !== el) return
  el.innerHTML = ''
  const mins = TFS.find(([k]) => k === S.tf)[1]
  const bars = resample(d.bars, mins).slice(-300)
  const sec = (t) => Math.floor(t / 1000)
  const T = S.tools
  const ch = LW.createChart(el, { ...CHART_OPTS, localization: { locale: 'uk-UA', priceFormatter: fmtP } })
  const cs = ch.addCandlestickSeries({ upColor: '#38c797', downColor: '#ef6a7f', borderVisible: false, wickUpColor: '#38c797', wickDownColor: '#ef6a7f' })
  cs.setData(bars.map((b) => ({ time: sec(b.t), open: b.o, high: b.h, low: b.l, close: b.c })))
  const closes = bars.map((b) => b.c)
  const series = (chart, arr, color, width = 1, extra = {}) => {
    const sr = chart.addLineSeries({ color, lineWidth: width, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, ...extra })
    sr.setData(bars.map((b, i) => (arr[i] == null || !isFinite(arr[i]) ? null : { time: sec(b.t), value: arr[i] })).filter(Boolean))
    return sr
  }
  // ті самі інструменти й кольори, що в програмі на ПК
  if (T.ema) { series(ch, ema(closes, 7), '#e6ae4c'); series(ch, ema(closes, 25), '#6aaee8'); series(ch, ema(closes, 99), '#b58be0') }
  if (T.bb) { const bb = bollinger(closes); series(ch, bb.up, '#5d7189', 1, { lineStyle: 2 }); series(ch, bb.mid, '#5d7189', 1, { lineStyle: 1 }); series(ch, bb.lo, '#5d7189', 1, { lineStyle: 2 }) }
  if (T.vwap) series(ch, vwap(bars), '#d98fb0')
  const line = (price, color, title, style = 2) => cs.createPriceLine({ price, color, lineWidth: 1, lineStyle: style, axisLabelVisible: !!title, title: title || '' })
  if (T.lv && d.lv) {
    for (const x of d.lv.resistance.slice(0, 3)) line(x.price, 'rgba(239,106,127,.55)')
    for (const x of d.lv.support.slice(0, 3)) line(x.price, 'rgba(56,199,151,.55)')
  }
  const f = d.fc ? d.fc[TF_HORIZON[S.tf]] : null
  if (S.showFc && f && f.direction) {
    const tu = f.range && f.range.touch_up_barrier, td = f.range && f.range.touch_down_barrier
    if (f.signal != null) {
      line(f.up_price, '#38c797', `LONG ${pct(f.p_up)}`, 0)
      line(f.down_price, '#ef6a7f', `SHORT ${pct(f.p_down)}`, 0)
    } else {
      line(f.up_price, '#38c797', noDir(f) ? (tu != null ? `↑ дійде ${pct(tu)}` : '↑ межа') : `ріст ${pct(split(f).up)}`, 0)
      line(f.down_price, '#ef6a7f', noDir(f) ? (td != null ? `↓ дійде ${pct(td)}` : '↓ межа') : `падіння ${pct(split(f).down)}`, 0)
    }
    if (f.range) { line(f.range.high, 'rgba(180,200,220,.6)', 'межа 80%', 2); line(f.range.low, 'rgba(180,200,220,.6)', 'межа 80%', 2) }
  }
  if (mode === 'sim') {
    for (const p of S.sim.positions) {
      if (p.symbol !== base + 'USDT' || (p.status !== 'open' && p.status !== 'pending')) continue
      line(p.entry || p.limit, '#d6dee8', p.status === 'pending' ? 'ліміт' : 'вхід', 1)
      if (p.sl) line(p.sl, '#ef6a7f', 'стоп', 1)
      if (p.tp) line(p.tp, '#38c797', 'тейк', 1)
      if (p.liq) line(p.liq, '#e6ae4c', 'ліквідація', 3)
    }
    ch.subscribeClick((param) => {
      if (!S.armed || !param.point) return
      const price = cs.coordinateToPrice(param.point.y)
      if (!(price > 0)) return
      S.form[S.armed] = String(+price.toPrecision(6))
      if (S.armed === 'limit') S.form.type = 'limit'
      S.armed = null
      render()
    })
  }
  // нижні панелі: обсяг, RSI, MACD — окремі графіки, синхронізовані за часом з основним
  const panes = []
  const pane = (id) => {
    const box = $('#' + id)
    if (!box) return null
    const pc = LW.createChart(box, { ...CHART_OPTS, layout: { ...CHART_OPTS.layout, attributionLogo: false }, timeScale: { ...CHART_OPTS.timeScale, visible: false }, handleScale: false, handleScroll: false })
    panes.push(pc)
    return pc
  }
  const pv = T.vol && pane('pane-vol')
  if (pv) {
    const h = pv.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false, priceFormat: { type: 'volume' } })
    h.setData(bars.map((b) => ({ time: sec(b.t), value: b.v, color: b.c >= b.o ? 'rgba(56,199,151,.5)' : 'rgba(239,106,127,.5)' })))
    S.volSeries = h
  }
  const pr = T.rsi && pane('pane-rsi')
  if (pr) {
    const r = series(pr, rsi(closes, 14), '#6aaee8', 1.5, { lastValueVisible: true })
    r.createPriceLine({ price: 70, color: '#5d7189', lineStyle: 2, lineWidth: 1, axisLabelVisible: false })
    r.createPriceLine({ price: 30, color: '#5d7189', lineStyle: 2, lineWidth: 1, axisLabelVisible: false })
  }
  const pm = T.macd && pane('pane-macd')
  if (pm) {
    const m = macd(closes)
    const hs = pm.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false })
    hs.setData(bars.map((b, i) => (m.hist[i] == null ? null : { time: sec(b.t), value: m.hist[i], color: m.hist[i] >= 0 ? 'rgba(56,199,151,.55)' : 'rgba(239,106,127,.55)' })).filter(Boolean))
    series(pm, m.line, '#6aaee8', 1.3); series(pm, m.sig, '#e6ae4c', 1.3)
  }
  const range = { from: bars.length - (mode === 'sim' ? 70 : 90), to: bars.length + 4 }
  ch.timeScale().setVisibleLogicalRange(range)
  for (const pc of panes) pc.timeScale().setVisibleLogicalRange(range)
  ch.timeScale().subscribeVisibleLogicalRangeChange((r) => { if (r) for (const pc of panes) pc.timeScale().setVisibleLogicalRange(r) })
  S.chart = ch; S.series = cs; S.chartMins = mins; S.charts = panes
}

// ---------------------------------------------------------------- живі ціни на екранах графіка й моделювання
async function liveTick() {
  const v = S.route.view
  if (document.visibilityState !== 'visible' || (v !== 'coin' && v !== 'sim')) return
  const base = S.route.base, d = S.data[base]
  try {
    if (d && d.bars) {
      const rows = await getJSON(`${FAPI}/fapi/v1/klines?symbol=${base}USDT&interval=5m&limit=2`)
      for (const k of rows) {
        const b = toBar(k), last = d.bars[d.bars.length - 1]
        if (b.t === last.t) d.bars[d.bars.length - 1] = b
        else if (b.t > last.t) d.bars.push(b)
      }
      const last = d.bars[d.bars.length - 1]
      const px = $('#px'); if (px) px.textContent = fmtP(last.c)
      if (S.series && S.chartMins) {
        const span = S.chartMins * 60000, t0 = Math.floor(last.t / span) * span
        const agg = d.bars.filter((b) => b.t >= t0)
        try {
          S.series.update({ time: Math.floor(t0 / 1000), open: agg[0].o, high: Math.max(...agg.map((b) => b.h)), low: Math.min(...agg.map((b) => b.l)), close: last.c })
          if (S.volSeries) S.volSeries.update({ time: Math.floor(t0 / 1000), value: agg.reduce((x, b) => x + b.v, 0), color: last.c >= agg[0].o ? 'rgba(56,199,151,.5)' : 'rgba(239,106,127,.5)' })
        } catch (e) { /* свічка старша за останню на графіку */ }
      }
      if (!S.marks[base + 'USDT']) S.marks[base + 'USDT'] = last.c
    }
    if (v === 'sim') {
      const syms = [...new Set(S.sim.positions.filter((p) => p.status === 'open').map((p) => p.symbol))]
      await Promise.all(syms.map(async (s) => {
        const r = await getJSON(`${FAPI}/fapi/v1/premiumIndex?symbol=${s}`).catch(() => null)
        if (r) S.marks[s] = +r.markPrice
      }))
      for (const p of S.sim.positions) {
        if (p.status !== 'open') continue
        const u = sim.unrealized(p, S.marks[p.symbol]), el = $('#pnl-' + p.id), mk = $('#mk-' + p.id)
        if (u && el) { el.textContent = `${u.pnl >= 0 ? '+' : ''}${u.pnl.toFixed(2)} USDT (${sgnPct(u.roi, 1)})`; el.className = `num ${u.pnl >= 0 ? 'up' : 'down'}` }
        if (mk) mk.textContent = fmtP(S.marks[p.symbol])
      }
      updateSummary()
    }
  } catch (e) { /* тимчасово без мережі */ }
}

// ---------------------------------------------------------------- маршрутизація та події
function parseRoute() {
  const m = location.hash.match(/^#\/(c|sim)\/([A-Z0-9]+)/i)
  S.route = m ? { view: m[1] === 'c' ? 'coin' : 'sim', base: m[2].toUpperCase() } : location.hash.startsWith('#/j') ? { view: 'journal' } : { view: 'list' }
  if (S.route.base) S.lastBase = S.route.base
}
function render() {
  const root = $('#root')
  const y = window.scrollY
  if (S.chart) { try { S.chart.remove() } catch (e) { /* вже знищено */ } S.chart = null; S.series = null }
  for (const c of S.charts) { try { c.remove() } catch (e) { /* вже знищено */ } }
  S.charts = []; S.volSeries = null; S.dirty = false
  const { view, base } = S.route
  if (view === 'coin' || view === 'sim') {
    const d = S.data[base]
    if (d && d.bars && !d.lv) d.lv = levels(closedOnly(d.bars).slice(-600))
    root.innerHTML = (view === 'coin' ? coinView(base) : simView(base)) + bottomNav()
    drawChart(base, view)
    if (view === 'sim') updateSummary()
  } else if (view === 'journal') {
    root.innerHTML = journalView() + bottomNav()
    if (!S.journal && S.ver && S.ver.journal) loadJournal().then(() => { if (S.route.view === 'journal') render() })
  } else {
    root.innerHTML = listView() + bottomNav()
  }
  if (S.search.open) {
    root.insertAdjacentHTML('beforeend', searchOverlay())
    const q = $('#search-q')
    if (q) { q.focus(); q.setSelectionRange(q.value.length, q.value.length) }
  } else window.scrollTo(0, y)
}
function closeSearch() { S.search.open = false; S.search.q = ''; document.body.classList.remove('noscroll') }
function ensureCoin(base) {
  if (S.data[base]) return
  S.data[base] = { loading: true }
  loadCoin({ symbol: base + 'USDT' }).then((d) => { d.fc = computeForecasts(d); S.data[base] = d; render() })
    .catch((err) => { S.data[base] = { error: err.message }; render() })
}
document.addEventListener('click', (e) => {
  S.lastTap = Date.now()
  const a = e.target.closest('a[data-close-search]')
  if (a) { closeSearch(); return }
  const b = e.target.closest('button')
  if (!b) return
  if (b.id === 'search-open') {
    S.search.open = true; document.body.classList.add('noscroll'); render()
    loadSymbols().then(() => { const r = $('#search-res'); if (r) r.innerHTML = searchResults() })
    return
  }
  if (b.id === 'search-close') { closeSearch(); render(); return }
  if (b.dataset.pin) {
    e.preventDefault(); e.stopPropagation()
    togglePin(b.dataset.pin)
    if (S.search.open) { const r = $('#search-res'); if (r) r.innerHTML = searchResults() } else render()
    return
  }
  if (b.dataset.sort) {
    const k = b.dataset.sort
    S.listSort = S.listSort.key === k ? { key: k, dir: -S.listSort.dir } : { key: k, dir: k === 'coin' ? 1 : -1 }
    lsSet('vp-sort', S.listSort); render(); return
  }
  if (b.id === 'filters') { S.showFilters = !S.showFilters; render(); return }
  if (b.dataset.filter) { S.listFilter = b.dataset.filter; lsSet('vp-filter', S.listFilter); render(); return }
  if (b.dataset.jracc) { S.jrAcc = b.dataset.jracc; render(); return }
  if (b.dataset.jrres) { S.jrRes = b.dataset.jrres; render(); return }
  if (b.dataset.tool) { S.tools[b.dataset.tool] = !S.tools[b.dataset.tool]; lsSet('vp-tools', S.tools); render(); return }
  const F = S.form
  if (b.id === 'refresh') { refresh(); return }
  if (b.dataset.h) { S.horizon = b.dataset.h; localStorage.setItem('h', S.horizon); render() }
  if (b.dataset.tf) { S.tf = b.dataset.tf; localStorage.setItem('tf', S.tf); render() }
  if (b.dataset.tog === 'fc') { S.showFc = !S.showFc; render() }
  if (b.dataset.tog === 'lv') { S.showLv = !S.showLv; render() }
  if (b.dataset.side) { F.side = b.dataset.side; S.ordErr = ''; render() }
  if (b.dataset.otype) { F.type = b.dataset.otype; render() }
  if (b.dataset.arm) { e.preventDefault(); S.armed = S.armed === b.dataset.arm ? null : b.dataset.arm; render() }
  if (b.dataset.mpct) { e.preventDefault(); F.margin = String(Math.floor(S.sim.balance * +b.dataset.mpct) / 100); render() }
  if (b.dataset.q) {
    e.preventDefault()
    const mark = curMark(S.route.base), ref = F.type === 'limit' && +F.limit > 0 ? +F.limit : mark
    if (!ref) return
    const sgn = F.side === 'LONG' ? 1 : -1, p = +b.dataset.p / 100
    F[b.dataset.q] = String(+(ref * (1 + (b.dataset.q === 'tp' ? sgn : -sgn) * p)).toPrecision(6))
    render()
  }
  if (b.id === 'from-fc') {
    const d = S.data[S.route.base], f = d && d.fc ? d.fc[TF_HORIZON[S.tf]] : null
    if (f && f.direction) {
      F.side = f.direction
      F.sl = String(+(f.direction === 'LONG' ? f.down_price : f.up_price).toPrecision(6))
      F.tp = String(+(f.direction === 'LONG' ? f.up_price : f.down_price).toPrecision(6))
      render()
    }
  }
  if (b.id === 'submit') {
    const base = S.route.base, d = S.data[base]
    const f = d && d.fc ? d.fc[TF_HORIZON[S.tf]] : null
    try {
      sim.place(S.sim, { symbol: base + 'USDT', side: F.side, type: F.type, margin: F.margin, lev: F.lev, limit: F.limit, sl: F.sl, tp: F.tp,
        mark: curMark(base), meta: f && f.direction ? { horizon: TF_HORIZON[S.tf], forecast: f.direction, p_dir: f.p_dir } : null })
      S.ordErr = ''; F.sl = ''; F.tp = ''; F.limit = ''
      toast(`${base}: ${F.side === 'LONG' ? 'лонг' : 'шорт'} відкрито`)
    } catch (err) { S.ordErr = err.message }
    render()
  }
  if (b.dataset.close) {
    const p = S.sim.positions.find((x) => x.id === +b.dataset.close)
    if (!p) return
    b.disabled = true; b.textContent = '…'
    closePosition(p)
  }
  if (b.dataset.edit) {
    const p = S.sim.positions.find((x) => x.id === +b.dataset.id)
    const k = b.dataset.edit
    const v = prompt(`${k === 'sl' ? 'Стоп-лос' : 'Тейк-профіт'} для ${p.symbol.replace(/USDT$/, '')} (порожньо — прибрати)`, p[k] ?? '')
    if (v === null) return
    try { sim.modify(S.sim, p, k, v.trim()) } catch (err) { toast(err.message) }
    render()
  }
  if (b.id === 'sim-reset') {
    if (confirm('Закрити все й почати з 1000 USDT?')) { S.sim = sim.reset(); render() }
  }
})
document.addEventListener('input', (e) => {
  if (e.target.id === 'search-q') {
    S.search.q = e.target.value
    const r = $('#search-res'); if (r) r.innerHTML = searchResults()
    return
  }
  const k = e.target.dataset && e.target.dataset.f
  if (!k) return
  S.form[k] = k === 'lev' ? +e.target.value : e.target.value.replace(',', '.')
  if (k === 'lev') { const l = $('#levv'); if (l) l.textContent = S.form.lev + 'x' }
  updateSummary()
})
document.addEventListener('focusout', () => {
  // відкладене оновлення екрана, якщо дані прийшли, поки людина вводила число
  setTimeout(() => {
    const a = document.activeElement
    if (S.dirty && !(a && (a.tagName === 'INPUT' || a.tagName === 'SELECT'))) render()
  }, 1600)
})
window.addEventListener('hashchange', () => {
  parseRoute(); window.scrollTo(0, 0)
  if (S.search.open) closeSearch()
  S.armed = null; S.ordErr = ''
  if (S.route.base) ensureCoin(S.route.base)
  render()
})
document.addEventListener('visibilitychange', () => {
  // телефон «спав» — одразу оновлюємо, бо таймери у фоні браузер зупиняє
  if (document.visibilityState !== 'visible') return
  if (S.updated && Date.now() - S.updated > 60000) refresh()
  simCheck()
})

export async function start(ver, appV) {
  S.appV = appV
  S.sim = sim.load()
  parseRoute()
  if (ver) await applyVersion(ver, true)
  if (!HORIZONS.includes(S.horizon)) S.horizon = '1h'
  if (!S.lastBase) S.lastBase = (S.cfg.coins[0] || DEFAULT_COINS[0]).base
  render()
  setInterval(liveTick, 5000)
  simCheck(); setInterval(simCheck, 30000)
  setTimeout(syncLoop, SYNC_EVERY)
  if (S.route.base) ensureCoin(S.route.base)
  await refresh()
  scheduleRefresh()
}
