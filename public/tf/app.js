// 자동 복사본 — 원본은 PC 의 tweb/static. 여기를 고치지 말고 원본을 고친 뒤 npm run sync:tf
// TradFi 읽기 전용 웹 화면 — 상태 5초 · 거래 30초 · 자산 60초마다 읽음(탭이 숨으면 쉼). 쓰는 주소는 GET 넷뿐.
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const KST = 9 * 3600;
  const COL = { up: '#26A69A', down: '#EF5350', live: '#F59E0B', card: '#151B23', sub: '#9AA7B4', line: '#263040' };
  const pad = n => String(n).padStart(2, '0');
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---- 숫자 모양 ----
  const fin = v => typeof v === 'number' && isFinite(v);
  const usd = (v, d = 2) => fin(v) ? v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '-';
  const sUsd = v => !fin(v) ? '-' : Math.abs(v) < 0.005 ? '$0.00' : (v > 0 ? '+' : '−') + '$' + usd(Math.abs(v));
  const sPct = (v, d = 2) => !fin(v) ? '-' : (Math.abs(v) < 0.5 * 10 ** -d ? (0).toFixed(d) : (v > 0 ? '+' : '−') + Math.abs(v).toFixed(d)) + '%';
  const sBp = v => !fin(v) ? '-' : (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(1);
  const cls = v => !fin(v) || Math.abs(v) < 0.005 ? '' : v > 0 ? 'up' : 'down';
  const kst = ms => { const d = new Date(ms + KST * 1000); return d; };
  const tShort = ms => { const d = kst(ms); return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
  const tClock = ms => { const d = kst(ms); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
  const dKey = ms => { const d = kst(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
  const dur = s => { if (!fin(s)) return '-'; s = Math.max(0, Math.round(s)); if (s < 60) return s + '초'; if (s < 3600) return Math.floor(s / 60) + '분 ' + pad(s % 60) + '초'; return Math.floor(s / 3600) + '시간 ' + pad(Math.floor(s % 3600 / 60)) + '분'; };
  const px = v => { if (!fin(v)) return '-'; const a = Math.abs(v); const d = a >= 1000 ? 2 : a >= 10 ? 3 : a >= 1 ? 4 : 5; return (+v.toFixed(d)).toString(); };
  const setTxt = (id, txt, c) => { const e = $(id); e.textContent = txt; e.className = e.className.replace(/\b(up|down|muted)\b/g, '').trim() + (c ? ' ' + c : ''); };
  const KIND = { tp: '익절', stop: '손절', time: '시간', flat: '청산', manual: '수동', adopt: '이어받음' };

  async function get(path) {
    const r = await fetch(path, { cache: 'no-store', credentials: 'same-origin' });
    const ct = r.headers.get('content-type') || '';
    if (r.status === 401 || r.status === 403 || !ct.includes('json')) throw Object.assign(new Error('login'), { login: true });   // Access 로그인이 풀리면 HTML 이 옴
    const j = await r.json();
    if (!r.ok) throw Object.assign(new Error(j.error || r.status), { status: r.status });
    return j;
  }

  // ---- 상태 ----
  let lastOk = 0, st = null;
  function chip(kind, text) {
    const c = $('chip');
    c.className = 'chip chip-' + kind;
    $('chipText').textContent = text;
    document.title = `TradFi ${text}`;
  }
  function statusOf(s) {
    if (s.halted) return ['err', '멈춤 · ' + s.halted];
    if (s.flattening) return ['warn', '전부 청산 중'];
    if (s.tradfi_unsigned) return ['err', 'TradFi 약관 서명 필요'];
    if (s.mode === 'live' && !s.live_ready) return ['warn', s.live_err ? '실거래 준비 실패' : '실거래 준비 중'];
    if (s.paused_today) return ['warn', '오늘 손실 한도 · 쉼'];
    if (!s.trading) return ['warn', '거래 정지'];
    if (!s.ws || !s.ws.market || (s.mode === 'live' && !s.ws.user)) return ['warn', '연결 끊김'];
    if (s.mode !== 'live') return ['info', '모의'];
    return ['ok', '정상'];
  }
  function renderState(s) {
    st = s;
    const [k, t] = statusOf(s);
    chip(k, t);
    const a = s.account || {}, L = s.live || {}, z = s.size || {}, li = s.lists || {};
    const live = s.mode === 'live';
    $('eq').textContent = usd(live ? a.equity : (s.paper || {}).E);
    $('eqSub').textContent = live
      ? `지갑 $${usd(a.wallet)} · 고점 $${usd(a.peak)}` + (a.pending ? ` · 기록 대기 ${sUsd(a.pending)}` : '') + (s.blackout && s.blackout.active ? ' · 회피 시간' : '')
      : '모의 모드(실계정 숫자 아님)';
    setTxt('kRet', sPct(a.ret_pct), cls(a.ret_pct));
    setTxt('kDay', sPct(a.day_pct), cls(a.day_pct));
    setTxt('kDd', sPct(a.dd_pct), fin(a.dd_pct) && a.dd_pct < -0.005 ? 'down' : '');
    setTxt('kUpnl', sUsd(a.upnl), cls(a.upnl));
    setTxt('sN', fin(L.n) ? String(L.n) : '-');
    $('sNs').textContent = fin(L.today_n) ? `오늘(UTC) ${L.today_n}건` : '';
    setTxt('sWin', fin(L.win) ? L.win.toFixed(1) + '%' : '-');
    setTxt('sBp', fin(L.avg_bp) ? sBp(L.avg_bp) + 'bp' : '-', cls(L.avg_bp));
    setTxt('sNet', sUsd(L.total_net), cls(L.total_net));
    $('sNets').textContent = fin(L.today_net) ? `오늘(UTC) ${sUsd(L.today_net)}` : '';
    setTxt('sSize', fin(z.usd) ? '$' + usd(z.usd) : '-');
    $('sSizes').textContent = fin(z.leverage) ? `${z.leverage}배 · 자본의 ${(100 * (z.s || 0)).toFixed(1)}%` : '';
    setTxt('sSym', fin(li.n_active) ? String(li.n_active) : '-');
    $('sSyms').textContent = li.name ? `목록 ${li.name}` : '';

    // 자산 탭 숫자
    setTxt('aNow', live ? '$' + usd(a.equity) : '-');
    setTxt('aPeak', live ? '$' + usd(a.peak) : '-');
    $('aPeakS').textContent = fin(a.dd_pct) ? `고점 대비 ${sPct(a.dd_pct)}` : '';
    setTxt('aRet', sPct(a.ret_pct), cls(a.ret_pct));
    setTxt('aNet', sUsd(L.total_net), cls(L.total_net));

    // 점검(개요)
    const ws = s.ws || {}, g = s.gate || {}, bo = s.blackout || {}, rest = s.rest || {};
    const ck = [
      ['엔진', 'ok', `${live ? '실거래' : '모의'} · 켠 지 ${dur(s.uptime_s)}`],
      ['거래', s.halted ? 'err' : (!s.trading || s.paused_today || s.flattening) ? 'warn' : 'ok',
        s.halted ? '멈춤 · ' + s.halted : s.flattening ? '전부 청산 중' : s.paused_today ? '오늘 손실 한도 · 쉼' : s.trading ? '진행' : '정지'],
      ['시세 연결', ws.market ? 'ok' : 'err', ws.market ? `받는 중(${fin(ws.market_age_ms) ? (ws.market_age_ms / 1000).toFixed(1) + '초 전' : '-'})` : '끊김'],
      ['내 주문 알림', !live ? 'ok' : ws.user ? 'ok' : 'err', !live ? '모의(필요 없음)' : ws.user ? '연결됨' : '끊김'],
      ['동시 체결 차단', g.closed ? 'warn' : 'ok', g.closed ? `닫힘(1분 ${g.count}건)` : `열림(1분 ${g.count ?? 0}/${g.M ?? '-'})`],
      ['회피 시간', 'ok', bo.active ? '지금 회피 중' : fin(bo.next_ms) ? `다음 ${tClock(bo.next_ms).slice(0, 5)}` : '-'],
      ['종목 목록', s.lists && s.lists.reselect && /실패|초과/.test(s.lists.reselect) ? 'warn' : 'ok', s.lists ? `${s.lists.name || '-'} · ${s.lists.reselect || '대기'}` : '-'],
      ['요청 한도(1분)', fin(rest.weight) && rest.weight > 1800 ? 'warn' : 'ok', fin(rest.weight) && rest.weight >= 0 ? `${rest.weight}/2400 · ${rest.rtt_ms ?? '-'}ms` : `${rest.rtt_ms ?? '-'}ms`],
    ];
    $('checks').innerHTML = ck.map(([k, c, v]) =>
      `<div><span class="ic ${c}" aria-label="${c === 'ok' ? '정상' : c === 'warn' ? '주의' : '문제'}">${c === 'ok' ? '✓' : '!'}</span><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`).join('');

    // 열린 포지션
    const rows = (s.symbols || []).filter(x => x.trade);
    const nOrd = (s.symbols || []).reduce((n, x) => n + ['buy', 'sell'].filter(k => x[k] && x[k].order && x[k].order.role === 'E').length, 0);
    $('posBadge').hidden = !rows.length; $('posBadge').textContent = rows.length;
    $('posNote').textContent = live ? `걸어 둔 진입 주문 ${nOrd}개 · 포지션마다 거래소에 익절·손절 주문이 걸려 있음` : '';
    $('posCnt').textContent = rows.length ? rows.length + '개' : '';
    $('posEmpty').style.display = rows.length ? 'none' : '';
    $('posTbl').style.display = rows.length ? '' : 'none';
    $('posTbl').tBodies[0].innerHTML = rows.map(x => {
      const t = x.trade, lg = t.side > 0;
      return `<tr><td>${esc(x.sym.replace(/USDT$/, ''))}</td><td><span class="side ${lg ? 'l' : 's'}">${lg ? '롱' : '숏'}</span></td>` +
        `<td class="r">${px(t.ent)}</td><td class="r">${px(t.tp)}</td><td class="r">${px(t.sl)}</td>` +
        `<td class="r">$${usd(Math.abs(t.qty * t.ent))}</td><td class="r ${cls(t.upnl_bp)}">${sBp(t.upnl_bp)}bp</td><td class="r">${dur(t.age_s)}</td></tr>`;
    }).join('');

    // 경고
    const w = (s.warns || []).slice().reverse();
    $('warnCnt').textContent = w.length ? `최근 ${w.length}개` : '';
    $('warns').innerHTML = w.length ? w.map(x => `<li><span class="t">${tShort(x.t)}</span>${esc(x.msg)}</li>`).join('') : '<li class="muted">경고 없음</li>';
  }

  async function pollState() {
    try {
      renderState(await get('api/state'));
      lastOk = Date.now();
    } catch (e) {
      if (e.login) chip('warn', 'ox64 로그인 필요 — 새로고침');
      else if (e.status === 503) chip('err', '엔진 응답 없음(봇 꺼짐?)');
      else chip('err', 'PC 연결 안 됨');
    }
    $('upd').textContent = lastOk ? `갱신 ${tClock(lastOk)}` : '';
  }

  // ---- 거래 ----
  let trades = [], trShow = 30;
  function renderTrades() {
    const list = trades.slice(0, trShow);
    $('trCnt').textContent = trades.length ? `전체 ${trades.length}건` : '';
    $('trTbl').tBodies[0].innerHTML = list.length ? list.map(x => {
      const lg = x.side > 0;
      return `<tr><td>${tShort(x.tx)}</td><td>${esc(String(x.sym).replace(/USDT$/, ''))}</td><td><span class="side ${lg ? 'l' : 's'}">${lg ? '롱' : '숏'}</span></td>` +
        `<td>${esc(KIND[x.kind] || x.kind)}</td><td class="r">${px(x.ent)}</td><td class="r">${px(x.px)}</td><td class="r">$${usd(Math.abs(x.qty * x.ent))}</td>` +
        `<td class="r ${cls(x.net)}">${sUsd(x.net)}</td><td class="r ${cls(x.net_bp)}">${sBp(x.net_bp)}</td><td class="r">${dur(x.hold_s)}</td></tr>`;
    }).join('') : '<tr><td colspan="10" class="muted">거래 없음</td></tr>';
    $('trMore').hidden = trades.length <= trShow;

    renderRecords();
  }

  // ---- 기록(달력 + 날짜별) ----
  let calMonth = null;                                     // 'YYYY-MM' (한국)
  function eqBefore(ms) {                                  // 그 시각 직전 자본(1분 점) — 없으면 NaN
    let lo = 0, hi = pts.length - 1, r = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (pts[m].t <= ms) { r = m; lo = m + 1; } else hi = m - 1; }
    return r >= 0 ? pts[r].v : (pts.length ? pts[0].v : NaN);
  }
  function daily() {
    const days = new Map();
    for (const x of trades) {
      const k = dKey(x.tx);
      const d = days.get(k) || { n: 0, w: 0, bad: 0, bp: 0, net: 0, pct: 0, pctOk: true };
      d.n++; d.w += x.net > 0 ? 1 : 0; d.bad += x.kind === 'tp' ? 0 : 1; d.bp += x.net_bp || 0; d.net += x.net || 0;
      const e = eqBefore(x.tx - 1000);
      if (fin(e) && e > 0) d.pct += 100 * (x.net || 0) / e; else d.pctOk = false;
      days.set(k, d);
    }
    return days;
  }
  function renderRecords() {
    const days = daily();
    const ks = [...days.keys()].sort().reverse();
    $('dayTbl').tBodies[0].innerHTML = ks.length ? ks.map(k => {
      const d = days.get(k), bp = d.bp / d.n, pc = d.pctOk ? d.pct : NaN;
      return `<tr><td>${k.slice(5)}</td><td class="r">${d.n}</td><td class="r">${(100 * d.w / d.n).toFixed(0)}%</td><td class="r">${d.bad}</td>` +
        `<td class="r ${cls(bp)}">${sBp(bp)}</td><td class="r ${cls(d.net)}">${sUsd(d.net)}</td><td class="r ${cls(pc)}">${sPct(pc)}</td></tr>`;
    }).join('') : '<tr><td colspan="7" class="muted">기록 없음</td></tr>';

    const today = dKey(Date.now());
    if (!calMonth) calMonth = today.slice(0, 7);
    const [Y, M] = calMonth.split('-').map(Number);
    $('calTitle').textContent = `${Y}년 ${M}월`;
    const first = new Date(Date.UTC(Y, M - 1, 1)), nd = new Date(Date.UTC(Y, M, 0)).getUTCDate(), lead = first.getUTCDay();
    let h = ['일', '월', '화', '수', '목', '금', '토'].map((w, i) => `<div class="wd${i === 0 ? ' sun' : i === 6 ? ' sat' : ''}">${w}</div>`).join('');
    for (let i = 0; i < lead; i++) h += '<div class="day out"></div>';
    let mn = 0, mNet = 0, mPct = 0, mOk = true, mW = 0;
    for (let dd = 1; dd <= nd; dd++) {
      const k = `${calMonth}-${pad(dd)}`, d = days.get(k);
      const c = [k === today ? 'today' : '', d ? (d.net > 0 ? 'pos' : d.net < 0 ? 'neg' : '') : ''].join(' ');
      h += `<div class="day ${c}"><span class="dn">${dd}</span>` + (d
        ? `<span class="pv ${cls(d.net)}">${sUsd(d.net)}</span><span class="pp ${cls(d.pct)}">${d.pctOk ? sPct(d.pct) : ''}</span><span class="pn">${d.n}건</span>`
        : '') + '</div>';
      if (d) { mn += d.n; mW += d.w; mNet += d.net; mPct += d.pct; mOk = mOk && d.pctOk; }
    }
    $('cal').innerHTML = h;
    $('calSum').innerHTML = mn ? `${mn}건 · 승률 ${(100 * mW / mn).toFixed(0)}% · <span class="${cls(mNet)}">${sUsd(mNet)}</span>` + (mOk ? ` (<span class="${cls(mPct)}">${sPct(mPct)}</span>)` : '') : '거래 없음';
  }
  const shiftMonth = n => { const [Y, M] = calMonth.split('-').map(Number); const d = new Date(Date.UTC(Y, M - 1 + n, 1)); calMonth = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`; renderRecords(); };
  $('calPrev').addEventListener('click', () => shiftMonth(-1));
  $('calNext').addEventListener('click', () => shiftMonth(1));
  $('trMore').addEventListener('click', () => { trShow += 50; renderTrades(); });
  async function pollTrades() {
    try { trades = await get('api/trades?kind=live&limit=5000'); renderTrades(); } catch (e) { /* 상태 칩이 알림 */ }
  }

  // ---- 자산 차트 ----
  const LW = window.LightweightCharts;
  let pts = [], tf = 'line', rg = 0, series = null, sKind = '';
  const chart = LW.createChart($('chart'), {
    autoSize: true,
    layout: { background: { type: LW.ColorType.Solid, color: COL.card }, textColor: COL.sub, fontSize: 11,
              fontFamily: 'Segoe UI, Malgun Gothic, Apple SD Gothic Neo, sans-serif', attributionLogo: true },
    grid: { vertLines: { color: 'rgba(38,48,64,.55)' }, horzLines: { color: 'rgba(38,48,64,.55)' } },
    rightPriceScale: { borderColor: COL.line, scaleMargins: { top: 0.16, bottom: 0.08 } },
    timeScale: {
      borderColor: COL.line, timeVisible: true, secondsVisible: false, rightOffset: 4, shiftVisibleRangeOnNewBar: false,
      tickMarkFormatter: (t, type) => {
        const d = new Date(t * 1000);
        if (type === LW.TickMarkType.Year) return String(d.getUTCFullYear());
        if (type === LW.TickMarkType.Month || type === LW.TickMarkType.DayOfMonth) return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
        return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
      },
    },
    crosshair: { mode: LW.CrosshairMode.Normal,
      vertLine: { color: '#5B6B80', width: 1, style: LW.LineStyle.Dashed, labelBackgroundColor: '#243041' },
      horzLine: { color: '#5B6B80', width: 1, style: LW.LineStyle.Dashed, labelBackgroundColor: '#243041' } },
    localization: { locale: 'ko-KR', priceFormatter: v => '$' + usd(v),
      timeFormatter: t => { const d = new Date(t * 1000); return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; } },
    handleScroll: { vertTouchDrag: false },
  });

  function data() {
    // 시간 칸을 고르게(빈 칸은 직전 값으로 채움) — 차트는 점 차례로 그려서, 빈 구간이 있으면 시간이 눌려 보임
    const now = Date.now();
    const p = (rg ? pts.filter(q => q.t >= now - rg * 1000) : pts).filter(q => q.v > 0);
    if (!p.length) return [];
    const t0 = Math.floor(p[0].t / 1000) + KST, t1 = Math.floor(p[p.length - 1].t / 1000) + KST;
    const line = tf === 'line';
    const step = line ? ((t1 - t0) > 4 * 86400 ? 300 : 60) : +tf;
    const out = [];
    let i = 0, prev = p[0].v;
    for (let b = Math.floor(t0 / step) * step; b <= t1; b += step) {
      let o = null, h = -Infinity, l = Infinity, c = null;
      while (i < p.length && Math.floor(p[i].t / 1000) + KST < b + step) {
        const v = p[i++].v;
        if (o === null) o = v;
        h = Math.max(h, v); l = Math.min(l, v); c = v;
      }
      if (line) { out.push({ time: b, value: c ?? prev }); }
      else out.push(c === null ? { time: b, open: prev, high: prev, low: prev, close: prev } : { time: b, open: o, high: h, low: l, close: c });
      if (c !== null) prev = c;
    }
    return out;
  }
  function draw(fit) {
    const kind = tf === 'line' ? 'L' : 'C';
    if (kind !== sKind) {
      if (series) chart.removeSeries(series);
      series = kind === 'L'
        ? chart.addSeries(LW.AreaSeries, { lineColor: COL.live, lineWidth: 2, topColor: 'rgba(245,158,11,.22)', bottomColor: 'rgba(245,158,11,.01)',
                                            priceLineVisible: true, lastValueVisible: true, crosshairMarkerRadius: 4 })
        : chart.addSeries(LW.CandlestickSeries, { upColor: COL.up, downColor: COL.down, borderUpColor: COL.up, borderDownColor: COL.down,
                                                  wickUpColor: COL.up, wickDownColor: COL.down });
      sKind = kind; fit = true;
    }
    const d = data();
    const keep = fit ? null : chart.timeScale().getVisibleLogicalRange();
    series.setData(d);
    $('chEmpty').style.display = d.length ? 'none' : 'flex';
    $('chEmpty').textContent = pts.length ? '이 기간 기록 없음' : '실계정 자산 기록이 아직 없습니다';
    if (fit) { userMoved = false; chart.timeScale().fitContent(); } else if (keep) chart.timeScale().setVisibleLogicalRange(keep);
    legend(null);
  }
  function legend(param) {
    if (!series) return;
    const hover = param && param.time !== undefined;
    let d = hover ? param.seriesData.get(series) : null;
    if (!d) { const a = series.data(); d = a.length ? a[a.length - 1] : null; }
    if (!d) { $('lg').innerHTML = ''; return; }
    const t = new Date(d.time * 1000), ts = `${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())} ${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`;
    let h = `<span class="t">${ts}</span>`;
    if (d.open !== undefined) {
      const ch = d.open ? (d.close / d.open - 1) * 100 : 0;
      h += `<span class="k">시</span><span class="v">$${usd(d.open)}</span><span class="k">고</span><span class="v">$${usd(d.high)}</span>` +
           `<span class="k">저</span><span class="v">$${usd(d.low)}</span><span class="k">종</span><span class="v">$${usd(d.close)}</span>` +
           `<span class="v ${cls(ch)}" style="margin-left:6px">${sPct(ch)}</span>`;
    } else h += `<span class="k">자본</span><span class="v">$${usd(d.value)}</span>`;
    $('lg').innerHTML = h;
  }
  chart.subscribeCrosshairMove(legend);
  let userMoved = false;
  for (const ev of ['pointerdown', 'wheel', 'touchstart']) $('chart').addEventListener(ev, () => { userMoved = true; }, { passive: true });
  $('chart').addEventListener('dblclick', () => { userMoved = false; chart.timeScale().fitContent(); });

  async function pollEquity() {
    try {
      // 엔진은 3000점 넘으면 솎음 → 최근 48시간은 따로 받아 1분 점 그대로 합침(화면 앱과 같은 방법)
      const since = Date.now() - 48 * 3600e3;
      const [all, recent] = await Promise.all([get('api/equity?since_ms=0'), get('api/equity?since_ms=' + since)]);
      const m = new Map();
      for (const p of all) if (fin(p.live)) m.set(p.t, p.live);
      for (const p of recent) if (fin(p.live)) m.set(p.t, p.live);
      const first = !pts.length;
      pts = [...m.entries()].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t, v }));
      draw(first);
      if (trades.length) renderRecords();
    } catch (e) { /* 상태 칩이 알림 */ }
  }
  for (const b of $('tfSeg').querySelectorAll('button')) b.addEventListener('click', () => {
    tf = b.dataset.tf; for (const x of $('tfSeg').children) x.classList.toggle('on', x === b); draw(true);
  });
  for (const b of $('rgSeg').querySelectorAll('button')) b.addEventListener('click', () => {
    rg = +b.dataset.rg; for (const x of $('rgSeg').children) x.classList.toggle('on', x === b); draw(true);
  });

  // ---- 탭(주소 #이름 — 새로고침해도 그 탭) ----
  const TABS = ['overview', 'assets', 'positions', 'history', 'records'];
  function showTab() {
    const t = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'overview';
    for (const a of document.querySelectorAll('.tabs a')) { const on = a.dataset.tab === t; a.classList.toggle('on', on); a.setAttribute('aria-selected', on); }
    for (const id of TABS) $('p-' + id).hidden = id !== t;
    if (t === 'assets') requestAnimationFrame(() => { if (series && !userMoved) chart.timeScale().fitContent(); });
    window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', showTab);
  showTab();

  // ---- 돌리기(탭이 숨으면 쉼, 돌아오면 바로 읽음) ----
  const timers = [];
  function start() {
    stop();
    pollState(); pollTrades(); pollEquity();
    timers.push(setInterval(pollState, 5000), setInterval(pollTrades, 30000), setInterval(pollEquity, 60000));
  }
  function stop() { while (timers.length) clearInterval(timers.pop()); }
  document.addEventListener('visibilitychange', () => document.hidden ? stop() : start());
  setInterval(() => { if (lastOk && Date.now() - lastOk > 20000) chip('err', `${Math.round((Date.now() - lastOk) / 1000)}초째 응답 없음`); }, 5000);
  start();
})();
