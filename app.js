// VP Crypto Signs — мобільна версія. Дані бере сам телефон напряму з Binance Futures,
// модель і перелік монет приходять з ПК (GitHub Pages). Нічого не збирає і не зберігає на сервері.
import { buildFeatures, FEATURE_VERSION, MIN_BARS } from './features.js'
import { forecast, HORIZON_BARS } from './model.js'
import { levels, ema, resample } from './indicators.js'

const FAPI = 'https://fapi.binance.com'
const BAR = 300000
const NEED_BARS = 2000
const SYNC_EVERY = 3 * 60 * 1000
const MAX_BAR_AGE_S = 12 * 60
const HORIZONS = ['15m', '30m', '1h', '4h', '1d']
const H_LABEL = { '15m': '15 хв', '30m': '30 хв', '1h': '1 год', '4h': '4 год', '1d': '1 день' }
const TFS = [['5m', 5], ['15m', 15], ['30m', 30], ['1h', 60], ['4h', 240]]
const TF_HORIZON = { '5m': '15m', '15m': '15m', '30m': '30m', '1h': '1h', '4h': '4h' }
const STATUS_UA = { validated: 'перевірена на історії', probabilities_only: 'ймовірності відкалібровані, перевага не підтверджена', unvalidated: 'не пройшла перевірку' }
const DEFAULT_COINS = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP'].map((b) => ({ base: b, symbol: b + 'USDT', name: b, pinned: false }))

const S = {
  ver: null, appV: '', cfg: { coins: DEFAULT_COINS, cost_rt: 0.0012 }, models: {},
  horizon: localStorage.getItem('h') || '1h', data: {}, btc: null, err: null, loading: false,
  route: { view: 'list' }, tf: localStorage.getItem('tf') || '15m', showFc: true, showLv: true, chart: null,
}
const $ = (sel, el = document) => el.querySelector(sel)
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

// ---------------------------------------------------------------- дані Binance
async function getJSON(url, opts) {
  const r = await fetch(url, opts)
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
    bars, at: Date.now(),
    funding: fr.map((x) => [x.fundingTime, +x.fundingRate]),
    fundingNow: prem ? +prem.lastFundingRate : null,
    ls: ls && ls[0] ? +ls[0].longShortRatio : null,
    chg24: tick ? +tick.priceChangePercent : null,
  }
}

// ---------------------------------------------------------------- прогноз
function computeForecasts(d) {
  const closed = closedOnly(d.bars)
  const res = {}
  if (closed.length < MIN_BARS) { for (const h of HORIZONS) res[h] = { reason: `замало свічок: ${closed.length} із ${MIN_BARS}` }; return res }
  const last = closed[closed.length - 1]
  const ageS = (Date.now() - (last.t + BAR)) / 1000
  const tail = closed.slice(-MIN_BARS)
  const miss = (MIN_BARS - 1) - (last.t - tail[0].t) / BAR
  const btcClosed = S.btc ? closedOnly(S.btc.bars) : null
  let feats = null
  for (const h of HORIZONS) {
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
  return res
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
  await Promise.all(HORIZONS.map((h) => loadModel(h).catch((e) => console.warn('model', h, e))))
  return true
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
    const coins = S.cfg.coins
    for (let i = 0; i < coins.length; i += 3) {
      await Promise.all(coins.slice(i, i + 3).map(async (c) => {
        try {
          const d = c.symbol === 'BTCUSDT' ? S.btc : await loadCoin(c)
          d.fc = computeForecasts(d)
          S.data[c.base] = d
        } catch (e) { S.data[c.base] = { error: e.message } }
      }))
      render()
    }
  } catch (e) {
    S.err = 'Binance не відповідає з цього телефона (' + e.message + '). Перевірте інтернет; якщо не допоможе — Binance Futures може бути недоступний у вашій мережі.'
  }
  S.loading = false
  S.updated = Date.now()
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
const sgnPct = (x, d = 2) => (x > 0 ? '+' : '') + x.toFixed(d) + '%'
function fmtDate(x) {
  const d = typeof x === 'number' ? new Date(x < 1e12 ? x * 1000 : x) : new Date(x)
  return isNaN(d) ? String(x) : d.toLocaleDateString('uk-UA')
}
const hhmm = (t) => new Date(t).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' })
function stars(level) {
  const n = { low: 1, medium: 2, high: 3 }[level]
  if (!n) return '<span class="stars none">—</span>'
  return `<span class="stars s${n}" aria-label="${n} з 3">${[1, 2, 3].map((i) => `<i class="${i <= n ? 'on' : ''}">★</i>`).join('')}</span>`
}

// ---------------------------------------------------------------- екрани
function header() {
  const st = S.err ? 'err' : S.loading ? 'busy' : 'ok'
  const when = S.updated ? hhmm(S.updated) : '…'
  return `<header class="top">
    <a class="brand" href="#/"><span class="v">V</span><span class="bt"><b>Crypto</b><b>Signs</b></span></a>
    <button class="sync ${st}" id="refresh" aria-label="Оновити дані"><i></i>${S.loading ? 'оновлення…' : 'дані ' + when}</button>
  </header>`
}
function horizonBar() {
  return `<nav class="hz" aria-label="Горизонт прогнозу">${HORIZONS.map((h) =>
    `<button class="${h === S.horizon ? 'on' : ''}" data-h="${h}" ${S.ver && S.ver.models && !S.ver.models[h] ? 'disabled' : ''}>${H_LABEL[h]}</button>`).join('')}</nav>`
}
function fcCell(f) {
  if (!f) return '<span class="muted small">…</span>'
  if (!f.direction) return `<span class="muted small" title="${esc(f.reason || '')}">немає</span>`
  const up = f.direction === 'LONG'
  return `<span class="dir ${up ? 'up' : 'down'}">${up ? '▲ ріст' : '▼ падіння'} <b>${pct(f.p_dir)}</b></span>${stars(f.confidence.level)}`
}
function listView() {
  const coins = [...S.cfg.coins].sort((a, b) => (b.pinned - a.pinned))
  const rows = coins.map((c) => {
    const d = S.data[c.base]
    const last = d && d.bars ? d.bars[d.bars.length - 1].c : null
    const f = d && d.fc ? d.fc[S.horizon] : null
    return `<a class="row" href="#/c/${c.base}">
      <span class="coin">${c.pinned ? '<i class="pin" title="закріплена на ПК">●</i>' : ''}<b>${esc(c.base)}</b><small>${esc(c.name || '')}</small></span>
      <span class="px num">${d && d.error ? '<span class="down small">помилка</span>' : fmtP(last)}
        ${d && d.chg24 != null ? `<small class="${d.chg24 >= 0 ? 'up' : 'down'}">${sgnPct(d.chg24)}</small>` : ''}</span>
      <span class="fc">${fcCell(f)}</span>
    </a>`
  }).join('')
  return `${header()}${horizonBar()}
    ${S.err ? `<p class="alert">${esc(S.err)}</p>` : ''}
    <main class="list">${rows}</main>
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

function coinView(base) {
  const c = S.cfg.coins.find((x) => x.base === base) || { base, symbol: base + 'USDT', name: base }
  const d = S.data[base]
  const h = TF_HORIZON[S.tf]
  const f = d && d.fc ? d.fc[h] : null
  const last = d && d.bars ? d.bars[d.bars.length - 1].c : null
  return `${header()}
  <div class="coinhead">
    <a href="#/" class="back" aria-label="Назад до списку">‹</a>
    <h1>${esc(base)}<small>${esc(c.name || '')}</small></h1>
    <span class="num big">${fmtP(last)}${d && d.chg24 != null ? `<small class="${d.chg24 >= 0 ? 'up' : 'down'}">${sgnPct(d.chg24)}</small>` : ''}</span>
  </div>
  <nav class="tfs" aria-label="Таймфрейм графіка">${TFS.map(([k]) => `<button class="${k === S.tf ? 'on' : ''}" data-tf="${k}">${k}</button>`).join('')}
    </nav>
  <nav class="tfs tgs" aria-label="Що показати на графіку">
    <button class="tog ${S.showLv ? 'on' : ''}" data-tog="lv">Рівні</button>
    <button class="tog fcbtn ${S.showFc ? 'on' : ''}" data-tog="fc">Прогноз</button></nav>
  <div id="chart" class="chart"></div>
  ${S.showFc ? fcPanel(f, h, last) : ''}
  ${d && d.lv ? levelsPanel(d.lv) : ''}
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
    <p class="fc-dir ${up ? 'up' : 'down'}">${up ? '▲ Ймовірніше ріст' : '▼ Ймовірніше падіння'} <b>${pct(f.p_dir)}</b></p>
    <div class="pbar" role="img" aria-label="падіння ${pct(f.p_down)}, бічний рух ${pct(f.p_flat)}, ріст ${pct(f.p_up)}">
      <i class="d" style="flex:${f.p_down}"></i><i class="f" style="flex:${f.p_flat}"></i><i class="u" style="flex:${f.p_up}"></i></div>
    <div class="plab small"><span class="down">падіння ${pct(f.p_down)}</span><span class="muted">бічний ${pct(f.p_flat)}</span><span class="up">ріст ${pct(f.p_up)}</span></div>
    <dl class="kv">
      <dt>Межа росту</dt><dd class="num up">${fmtP(f.up_price)} <small>+${(f.barrier * 100).toFixed(2)}%</small></dd>
      <dt>Межа падіння</dt><dd class="num down">${fmtP(f.down_price)} <small>−${(f.barrier * 100).toFixed(2)}%</small></dd>
      ${rng ? `<dt>Типовий хід</dt><dd class="num">${sgnPct(Math.min(rng.low, rng.high))} … ${sgnPct(Math.max(rng.low, rng.high))}</dd>` : ''}
      <dt>Діє до</dt><dd class="num">${hhmm(f.valid_until)}</dd>
    </dl>
    <p class="small ${f.trade_signal ? 'up' : 'muted'}">${f.trade_signal
      ? `Угода в цьому напрямку статистично окупається: очікувана вигода після комісій ${sgnPct(f.ev_net * 100)}.`
      : `Після комісій і проковзування очікувана вигода ${sgnPct(f.ev_net * 100)} — напрямок оцінено, але для угоди перевага замала.`}</p>
    ${f.strength === 'weak' ? '<p class="small warn">Ймовірності росту й падіння майже рівні — напрямок дуже слабкий.</p>' : ''}
    ${votes.length ? `<ul class="votes small">${votes.map((v) => `<li><span>${esc(v.name)}</span><b class="${v.vote > 0 ? 'up' : 'down'}">${v.vote > 0 ? 'за ріст' : 'за падіння'}</b></li>`).join('')}</ul>` : ''}
    ${(f.notes || []).map((n) => `<p class="small muted">${esc(n)}</p>`).join('')}
    <p class="small muted">Модель: ${STATUS_UA[f.status] || f.status}. Впевненість спрощена (оцінка ${f.confidence.score}).</p>
  </section>`
}
function levelsPanel(lv) {
  const li = (x, cls) => `<li><span class="num ${cls}">${fmtP(x.price)}</span><small>${sgnPct(x.dist_pct)}</small></li>`
  return `<section class="card"><h2>Рівні (5m)</h2><div class="lv">
    <div><h3>Опір</h3><ul>${lv.resistance.map((x) => li(x, 'down')).join('') || '<li class="muted">—</li>'}</ul></div>
    <div><h3>Підтримка</h3><ul>${lv.support.map((x) => li(x, 'up')).join('') || '<li class="muted">—</li>'}</ul></div></div></section>`
}

// ---------------------------------------------------------------- графік
let chartLib = null
function loadChartLib() {
  if (chartLib) return chartLib
  chartLib = new Promise((res, rej) => {
    const s = document.createElement('script')
    s.src = 'https://cdn.jsdelivr.net/npm/lightweight-charts@4.2.0/dist/lightweight-charts.standalone.production.js'
    s.onload = () => res(window.LightweightCharts); s.onerror = () => rej(new Error('бібліотека графіка не завантажилась'))
    document.head.appendChild(s)
  })
  return chartLib
}
async function drawChart(base) {
  const el = $('#chart')
  const d = S.data[base]
  if (!el) return
  if (!d || !d.bars) { el.innerHTML = '<p class="muted pad">Завантажую свічки…</p>'; return }
  let LW
  try { LW = await loadChartLib() } catch (e) { el.innerHTML = `<p class="muted pad">${esc(e.message)}</p>`; return }
  if (!$('#chart')) return
  el.innerHTML = ''
  const mins = TFS.find(([k]) => k === S.tf)[1]
  const bars = resample(d.bars, mins).slice(-300)
  const sec = (t) => Math.floor(t / 1000)
  const ch = LW.createChart(el, {
    autoSize: true, layout: { background: { color: '#141c25' }, textColor: '#8596a8', fontSize: 11 },
    grid: { vertLines: { color: '#1c2733' }, horzLines: { color: '#1c2733' } },
    rightPriceScale: { borderColor: '#273443' }, timeScale: { borderColor: '#273443', timeVisible: true, rightOffset: 4 },
    localization: { locale: 'uk-UA', priceFormatter: fmtP }, crosshair: { mode: 0 },
  })
  const cs = ch.addCandlestickSeries({ upColor: '#38c797', downColor: '#ef6a7f', borderVisible: false, wickUpColor: '#38c797', wickDownColor: '#ef6a7f' })
  cs.setData(bars.map((b) => ({ time: sec(b.t), open: b.o, high: b.h, low: b.l, close: b.c })))
  const closes = bars.map((b) => b.c)
  for (const [n, col] of [[25, '#e6ae4c'], [99, '#6aaee8']]) {
    const e = ema(closes, n)
    const s = ch.addLineSeries({ color: col, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false })
    s.setData(bars.map((b, i) => (e[i] == null ? null : { time: sec(b.t), value: e[i] })).filter(Boolean))
  }
  if (S.showLv && d.lv) {
    for (const x of d.lv.resistance.slice(0, 3)) cs.createPriceLine({ price: x.price, color: 'rgba(239,106,127,.55)', lineWidth: 1, lineStyle: 2, axisLabelVisible: false })
    for (const x of d.lv.support.slice(0, 3)) cs.createPriceLine({ price: x.price, color: 'rgba(56,199,151,.55)', lineWidth: 1, lineStyle: 2, axisLabelVisible: false })
  }
  const f = d.fc ? d.fc[TF_HORIZON[S.tf]] : null
  if (S.showFc && f && f.direction) {
    cs.createPriceLine({ price: f.up_price, color: '#38c797', lineWidth: 1, lineStyle: 0, axisLabelVisible: true, title: `ріст ${pct(f.p_up)}` })
    cs.createPriceLine({ price: f.down_price, color: '#ef6a7f', lineWidth: 1, lineStyle: 0, axisLabelVisible: true, title: `падіння ${pct(f.p_down)}` })
  }
  ch.timeScale().setVisibleLogicalRange({ from: bars.length - 90, to: bars.length + 4 })
  S.chart = ch
}

// ---------------------------------------------------------------- маршрутизація та події
function parseRoute() {
  const m = location.hash.match(/^#\/c\/([A-Z0-9]+)/i)
  S.route = m ? { view: 'coin', base: m[1].toUpperCase() } : { view: 'list' }
}
function render() {
  const root = $('#root')
  const y = window.scrollY
  if (S.chart) { try { S.chart.remove() } catch (e) { /* вже знищено */ } S.chart = null }
  if (S.route.view === 'coin') {
    const d = S.data[S.route.base]
    if (d && d.bars && !d.lv) d.lv = levels(closedOnly(d.bars).slice(-600))
    root.innerHTML = coinView(S.route.base)
    drawChart(S.route.base)
  } else {
    root.innerHTML = listView()
  }
  window.scrollTo(0, y)
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('button')
  if (!b) return
  if (b.id === 'refresh') { refresh(); return }
  if (b.dataset.h) { S.horizon = b.dataset.h; localStorage.setItem('h', S.horizon); render() }
  if (b.dataset.tf) { S.tf = b.dataset.tf; localStorage.setItem('tf', S.tf); render() }
  if (b.dataset.tog === 'fc') { S.showFc = !S.showFc; render() }
  if (b.dataset.tog === 'lv') { S.showLv = !S.showLv; render() }
})
window.addEventListener('hashchange', () => {
  parseRoute(); window.scrollTo(0, 0)
  const b = S.route.base
  if (S.route.view === 'coin' && !S.data[b]) {
    // монета не з переліку — підвантажуємо окремо
    loadCoin({ symbol: b + 'USDT' }).then((d) => { d.fc = computeForecasts(d); S.data[b] = d; render() })
      .catch((err) => { S.data[b] = { error: err.message }; render() })
  }
  render()
})
document.addEventListener('visibilitychange', () => {
  // телефон «спав» — одразу оновлюємо, бо таймери у фоні браузер зупиняє
  if (document.visibilityState === 'visible' && S.updated && Date.now() - S.updated > 60000) refresh()
})

export async function start(ver, appV) {
  S.appV = appV
  parseRoute()
  if (ver) await applyVersion(ver, true)
  if (!HORIZONS.includes(S.horizon)) S.horizon = '1h'
  render()
  await refresh()
  scheduleRefresh()
  setTimeout(syncLoop, SYNC_EVERY)
}
