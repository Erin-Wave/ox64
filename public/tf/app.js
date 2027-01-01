// 자동 복사본 — 원본은 PC 의 tweb/static. 여기를 고치지 말고 원본을 고친 뒤 npm run sync:tf
// TradFi 읽기 전용 웹 화면 — 폰 세로 화면 먼저(2026-12-21). 상태 5초 · 거래 30초(포지션 이력·기록 탭일 때) · 자산 봉 60초(자산 탭일 때) — 탭이 숨으면 쉼.
// 쓰는 주소는 GET 넷뿐. 시각은 전부 한국 시각(UTC+9): 오늘 · 달력 · 차트 칸.
// 원금(입출금 누계) · 한국 날짜 오늘 손익 · 거래마다 직전 자본(eb) · 자산 봉은 tweb 이 엔진 기록에서 계산해 덧붙인다(tweb/server.py).
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const KST = 9 * 3600;
  const style = getComputedStyle(document.documentElement);
  const ink = key => style.getPropertyValue('--' + key).trim();
  const COL = { up: ink('up'), down: ink('down'), brand: ink('brand'), exp: ink('warn'), prin: ink('sub'), card: ink('card'), sub: ink('sub'), line: ink('line') };
  const FONT = "'Proxima Nova', 'Apple SD Gothic Neo', 'Malgun Gothic', 'Noto Sans KR', sans-serif";
  const pad = n => String(n).padStart(2, '0');
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---- 숫자 · 시각 모양 ----
  const fin = v => typeof v === 'number' && isFinite(v);
  const usd = (v, d = 2) => fin(v) ? v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '-';
  const sgn = v => v > 0 ? '+' : v < 0 ? '−' : '';
  const sNum = (v, d = 2) => !fin(v) ? '-' : Math.abs(v) < 0.5 * 10 ** -d ? (0).toFixed(d) : sgn(v) + usd(Math.abs(v), d);
  const sUsd = v => !fin(v) ? '-' : Math.abs(v) < 0.005 ? '$0.00' : sgn(v) + '$' + usd(Math.abs(v));
  const sPct = (v, d = 2) => !fin(v) ? '-' : (Math.abs(v) < 0.5 * 10 ** -d ? (0).toFixed(d) : sgn(v) + Math.abs(v).toFixed(d)) + '%';
  const sBp = v => !fin(v) ? '-' : (Math.abs(v) < 0.05 ? '' : sgn(v)) + Math.abs(v).toFixed(1);
  const cls = (v, eps = 0.005) => !fin(v) || Math.abs(v) < eps ? '' : v > 0 ? 'up' : 'down';
  const cNum = v => {                                       // 달력 칸 — $ 없이 짧게(+4.68 · +12.3 · +123 · +1,234)
    if (!fin(v)) return '';
    const a = Math.abs(v);
    if (a < 0.005) return '0.00';
    return sgn(v) + (a >= 100 ? Math.round(a).toLocaleString('en-US') : a.toFixed(a >= 10 ? 1 : 2));
  };
  const kd = ms => new Date(ms + KST * 1000);
  const tShort = ms => { const d = kd(ms); return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
  const tClock = ms => { const d = kd(ms); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
  const dKey = ms => { const d = kd(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
  const dur = s => { if (!fin(s)) return '-'; s = Math.max(0, Math.round(s)); if (s < 60) return s + '초'; if (s < 3600) return Math.floor(s / 60) + '분 ' + pad(s % 60) + '초'; return Math.floor(s / 3600) + '시간 ' + pad(Math.floor(s % 3600 / 60)) + '분'; };
  const px = v => { if (!fin(v)) return '-'; const a = Math.abs(v); const d = a >= 1000 ? 2 : a >= 10 ? 3 : a >= 1 ? 4 : 5; return (+v.toFixed(d)).toString(); };
  const setTxt = (id, txt, c) => { const e = $(id); e.textContent = txt; e.className = e.className.replace(/\b(up|down)\b/g, '').trim() + (c ? ' ' + c : ''); };
  const setHtml = (id, html, c) => { const e = $(id); e.innerHTML = html; e.className = e.className.replace(/\b(up|down)\b/g, '').trim() + (c ? ' ' + c : ''); };
  const KIND = { tp: '익절', stop: '손절', time: '시간', flatten: '전부 청산', liq: '강제 청산', opposite: '반대 체결', sync: '정리', other: '기타', manual: '수동', adopt: '이어받음' };
  const WD = ['일', '월', '화', '수', '목', '금', '토'];

  async function get(path) {
    const r = await fetch(path, { cache: 'no-store', credentials: 'same-origin' });
    const ct = r.headers.get('content-type') || '';
    if (r.status === 401 || r.status === 403 || !ct.includes('json')) throw Object.assign(new Error('login'), { login: true });   // Access 로그인이 풀리면 HTML 이 옴
    const j = await r.json();
    if (!r.ok) throw Object.assign(new Error(j.error || r.status), { status: r.status });
    return j;
  }

  // ---- 상태 — 맨 위엔 탭만, 문제가 있을 때만 탭 밑에 한 줄 ----
  let st = null, lastOk = 0;
  function status(kind, text) {
    const a = $('alert');
    a.hidden = kind === 'ok';
    a.className = 'alert alert-' + kind;
    a.textContent = kind === 'ok' ? '' : text;
    $('sumDot').className = 'dot ' + kind;
    $('sumTxt').textContent = text;
    document.title = kind === 'ok' ? 'TradFi' : `TradFi · ${text}`;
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
    status(k, t);
    const a = s.account || {}, L = s.live || {}, z = s.size || {}, li = s.lists || {}, tw = s.tw || {}, P = s.paper || {};
    const live = s.mode === 'live';
    const eq = live ? a.equity : P.E;
    $('eq').textContent = usd(eq);

    // 수익금 = 자본 − 원금(실거래 시작 자본 + 입출금) · 수익률·고점 대비 = 엔진의 입출금 뺀 지수(트레이·BN 과 같은 값) · 오늘 = 한국 날짜 0시부터
    const prin = live ? tw.principal : P.E0;
    const pnl = fin(eq) && fin(prin) ? eq - prin : NaN;
    setHtml('kPnl', fin(pnl) ? `${sNum(pnl)}<span class="u">USDT</span>` : '-', cls(pnl));
    const ret = live ? a.ret_pct : P.ret_pct;
    setTxt('kRet', sPct(ret), cls(ret));
    const td = live ? tw.today : null;
    setHtml('kDay', td && fin(td.usd) ? `${sNum(td.usd)}<span class="u">USDT</span>` : '-', td ? cls(td.usd) : '');
    setTxt('kDayS', td && fin(td.pct) ? sPct(td.pct) : '', td ? cls(td.pct) : '');
    const dd = live ? a.dd_pct : NaN;
    setTxt('kDd', sPct(dd), fin(dd) && dd < -0.005 ? 'down' : '');
    const ddU = live && fin(a.equity) && fin(a.peak) ? a.equity - a.peak : NaN;
    setTxt('kDdS', fin(ddU) && ddU < -0.005 ? `${sNum(ddU)} USDT` : '', 'down');

    setTxt('sN', fin(L.n) ? L.n.toLocaleString('en-US') : '-');
    setTxt('sWin', fin(L.win) ? L.win.toFixed(1) + '%' : '-');
    setTxt('sBp', fin(L.avg_bp) ? sBp(L.avg_bp) + 'bp' : '-', cls(L.avg_bp, 0.05));
    setTxt('sNet', sUsd(L.total_net), cls(L.total_net));
    setTxt('sSize', fin(z.usd) ? '$' + usd(z.usd, 0) : '-');
    setTxt('sSym', fin(li.n_active) ? String(li.n_active) : '-');

    // 점검 · 경고(접힘)
    const now = s.server_time || Date.now();
    $('updated').textContent = tClock(now) + ' KST 업데이트';
    const w = (s.warns || []).slice().reverse();
    const w24 = w.filter(x => now - x.t < 86400e3).length;
    $('sumWarn').textContent = w24 ? `경고 ${w24}` : '';
    const ws = s.ws || {}, g = s.gate || {}, bo = s.blackout || {}, rest = s.rest || {};
    const ck = [
      ['엔진', 'ok', `${live ? '실거래' : '모의'} · 켠 지 ${dur(s.uptime_s)}`],
      ['거래', s.halted ? 'err' : (!s.trading || s.paused_today || s.flattening) ? 'warn' : 'ok',
        s.halted ? '멈춤 · ' + s.halted : s.flattening ? '전부 청산 중' : s.paused_today ? '오늘 손실 한도 · 쉼' : s.trading ? '진행' : '정지'],
      ['시세 연결', ws.market ? 'ok' : 'err', ws.market ? `받는 중 · ${fin(ws.market_age_ms) ? (ws.market_age_ms / 1000).toFixed(1) + '초 전' : '-'}` : '끊김'],
      ['내 주문 알림', !live || ws.user ? 'ok' : 'err', !live ? '모의' : ws.user ? '연결됨' : '끊김'],
      ['동시 체결 차단', g.closed ? 'warn' : 'ok', g.closed ? `닫힘 · 1분 ${g.count}건` : `열림 · 1분 ${g.count ?? 0}/${g.M ?? '-'}`],
      ['회피 시간', 'ok', bo.active ? '지금 회피 중' : fin(bo.next_ms) ? `다음 ${tClock(bo.next_ms)}` : '-'],
      ['종목 목록', li.reselect && /실패|초과/.test(li.reselect) ? 'warn' : 'ok', `${li.name || '-'} · ${li.reselect || '대기'}`],
      ['요청 한도', fin(rest.weight) && rest.weight > 1800 ? 'warn' : 'ok', fin(rest.weight) && rest.weight >= 0 ? `${rest.weight}/2400 · ${rest.rtt_ms ?? '-'}ms` : `${rest.rtt_ms ?? '-'}ms`],
    ];
    $('checks').innerHTML = ck.map(([kk, c, v]) => `<div><span class="ic ${c}"></span><span class="k">${esc(kk)}</span><span class="v">${esc(v)}</span></div>`).join('');
    $('warns').innerHTML = w.length ? w.map(x => `<li><span class="t">${tShort(x.t)}</span>${esc(x.msg)}</li>`).join('') : '<li>경고 없음</li>';

    // 열린 포지션 — 종목 글자색 = 방향(롱 초록 · 숏 빨강), bp · 평가 손익 $ 만
    const rows = (s.symbols || []).filter(x => x.trade).map(x => {
      const tr = x.trade, n = Math.abs(tr.qty * tr.ent);
      return { sym: String(x.sym).replace(/USDT$/, ''), lg: tr.side > 0, bp: tr.upnl_bp, u: fin(tr.upnl_bp) && fin(n) ? tr.upnl_bp * n / 1e4 : NaN };
    }).sort((p, q) => (fin(p.u) ? p.u : 0) - (fin(q.u) ? q.u : 0));
    $('posBadge').hidden = !rows.length; $('posBadge').textContent = rows.length;
    if (!rows.length) $('posList').innerHTML = '<div class="none">포지션 없음</div>';
    else {
      const sum = rows.reduce((q, r) => q + (fin(r.u) ? r.u : 0), 0);
      $('posList').innerHTML = (rows.length > 1 ? `<div class="prow tot"><span class="n">${rows.length}개</span><span class="usd push ${cls(sum)}">${sUsd(sum)}</span></div>` : '') +
        rows.map(r => `<div class="prow"><span class="sym ${r.lg ? 'l' : 's'}">${esc(r.sym)} <small>${r.lg ? '롱' : '숏'}</small></span><span class="bp ${cls(r.bp, 0.05)}">${sBp(r.bp)}bp</span>` +
                      `<span class="usd ${cls(r.u)}">${sUsd(r.u)}</span></div>`).join('');
    }

    // 자산 차트: 원금·기대선 자료 · 마지막 봉을 지금 자본으로
    setFlows(live ? tw.flows : null, tw.exp_day);
    if (live) tick(a.equity, now);
  }

  async function pollState() {
    try {
      renderState(await get('api/state'));
      lastOk = Date.now();
    } catch (e) {
      if (e.login) status('warn', 'ox64 로그인 필요 — 새로고침');
      else if (e.status === 503) status('err', '엔진 응답 없음(봇 꺼짐?)');
      else status('err', 'PC 연결 안 됨');
    }
  }

  // ---- 거래(포지션 이력 · 기록) — 처음엔 전부, 그 뒤엔 최근 100건만 받아 앞에 붙임 ----
  let trades = [], trShow = 40, trAt = 0, trBusy = false;
  const tkey = x => `${x.sym}|${x.te}|${x.tx}|${x.qty}`;
  async function pollTrades() {
    if (trBusy) return;
    trBusy = true;
    try {
      for (let k = 0; k < 2; k++) {
        const full = !trAt;
        const j = await get('api/trades?kind=live&limit=' + (full ? 5000 : 100));
        if (!Array.isArray(j)) return;
        if (full) trades = j;
        else {
          const have = new Set(trades.slice(0, 400).map(tkey));
          const add = j.filter(x => !have.has(tkey(x)));
          if (add.length >= j.length && j.length >= 100) { trAt = 0; continue; }   // 오래 쉬어 100건이 다 새 것 — 전부 다시
          if (add.length) trades = add.concat(trades);
        }
        trAt = Date.now();
        renderTrades();
        renderRecords();
        return;
      }
    } catch (e) { /* 상태 줄이 알림 */ } finally { trBusy = false; }
  }

  function renderTrades() {
    const list = trades.slice(0, trShow);
    $('trList').innerHTML = list.length ? list.map(x => {
      const lg = x.side > 0;
      return `<div class="tr"><div class="l1"><span class="sym ${lg ? 'l' : 's'}">${esc(String(x.sym).replace(/USDT$/, ''))} <small>${lg ? '롱' : '숏'}</small></span>` +
        `<span class="kd">${esc(KIND[x.kind] || x.kind || '')}</span><span class="net ${cls(x.net)}">${sUsd(x.net)}</span></div>` +
        `<div class="l2"><span>${tShort(x.tx)}</span><span>${dur(x.hold_s)}</span><span class="px">${px(x.ent)} → ${px(x.px)}</span>` +
        `<span class="bp ${cls(x.net_bp, 0.05)}">${sBp(x.net_bp)}bp</span></div></div>`;
    }).join('') : `<div class="none">${trAt ? '거래 없음' : '불러오는 중…'}</div>`;
    $('trMore').hidden = trades.length <= trShow;
  }
  $('trMore').addEventListener('click', () => { trShow += 60; renderTrades(); });

  // ---- 기록(달력 + 날짜별) — 칸 = 한국 날짜, 금액 = 그날 끝난 거래 순익 합, % = 거래마다 (순익 ÷ 직전 자본) 합 ----
  let calMonth = null;
  function daily() {
    const days = new Map();
    for (const x of trades) {
      const k = dKey(x.tx);
      const d = days.get(k) || { n: 0, w: 0, bad: 0, bp: 0, net: 0, pct: 0, pctOk: true };
      d.n++; d.w += x.net > 0 ? 1 : 0; d.bad += x.kind === 'tp' ? 0 : 1; d.bp += x.net_bp || 0; d.net += x.net || 0;
      if (fin(x.eb) && x.eb > 0) d.pct += 100 * (x.net || 0) / x.eb; else d.pctOk = false;
      days.set(k, d);
    }
    return days;
  }
  function renderRecords() {
    const days = daily();
    const today = dKey(st && st.server_time ? st.server_time : Date.now());
    if (!calMonth) calMonth = today.slice(0, 7);
    const [Y, M] = calMonth.split('-').map(Number);
    $('calTitle').textContent = `${Y}년 ${M}월`;
    const nd = new Date(Date.UTC(Y, M, 0)).getUTCDate(), lead = new Date(Date.UTC(Y, M - 1, 1)).getUTCDay();
    let h = WD.map((w, i) => `<div class="wd${i === 0 ? ' sun' : i === 6 ? ' sat' : ''}">${w}</div>`).join('');
    for (let i = 0; i < lead; i++) h += '<div class="day out"></div>';
    let mn = 0, mNet = 0, mPct = 0, mOk = true, mW = 0;
    const rows = [];
    for (let dd = 1; dd <= nd; dd++) {
      const k = `${calMonth}-${pad(dd)}`, d = days.get(k);
      const c = [k === today ? 'today' : '', d ? (d.net > 0.005 ? 'pos' : d.net < -0.005 ? 'neg' : '') : ''].join(' ');
      h += `<div class="day ${c}"><span class="dn">${dd}</span>` +
        (d ? `<span class="pv ${cls(d.net)}">${cNum(d.net)}</span><span class="pp ${cls(d.pct)}">${d.pctOk ? sPct(d.pct) : ''}</span>` : '') + '</div>';
      if (d) { mn += d.n; mW += d.w; mNet += d.net; mPct += d.pct; mOk = mOk && d.pctOk; rows.push([dd, k, d]); }
    }
    $('cal').innerHTML = h;
    $('calSum').innerHTML = mn
      ? `${mn.toLocaleString('en-US')}건 · 승률 ${(100 * mW / mn).toFixed(0)}% · <b class="${cls(mNet)}">${sUsd(mNet)}</b>` + (mOk ? ` · <b class="${cls(mPct)}">${sPct(mPct)}</b>` : '')
      : (trAt ? '거래 없음' : '');
    $('dayList').hidden = !rows.length;
    $('dayList').innerHTML = rows.reverse().map(([dd, k, d]) => {
      const bp = d.bp / d.n, pc = d.pctOk ? d.pct : NaN, wd = WD[new Date(Date.UTC(Y, M - 1, dd)).getUTCDay()];
      return `<div class="drow"><div class="l1"><span class="d">${k.slice(5)}<span class="w">${wd}</span></span>` +
        `<span class="net ${cls(d.net)}">${sUsd(d.net)}</span><span class="pc ${cls(pc)}">${sPct(pc)}</span></div>` +
        `<div class="l2">${d.n}건 · 승률 ${(100 * d.w / d.n).toFixed(0)}% · 손절·시간 ${d.bad} · 건당 ${sBp(bp)}bp</div></div>`;
    }).join('');
  }
  const shiftMonth = n => { const [Y, M] = calMonth.split('-').map(Number); const d = new Date(Date.UTC(Y, M - 1 + n, 1)); calMonth = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`; renderRecords(); };
  $('calPrev').addEventListener('click', () => shiftMonth(-1));
  $('calNext').addEventListener('click', () => shiftMonth(1));

  // ---- 자산 차트 — 봉 = tweb 이 1분 자본 점으로 만든 한국 시각 칸, 처음 300개만 받고 왼쪽으로 옮기면 더 받음 ----
  const LW = window.LightweightCharts;
  const NVIS = 36, NVIS_LINE = 288, LIMIT = 300, LIMIT_LINE = 600;    // 처음 보이는 봉 수(캔들 36 · 선 = 5분 점 하루치)
  let tf = '3600', bars = [], more = false, oldBusy = false, gen = 0, barsAt = 0, chartOn = false;
  let series = null, sKind = '', pS = null, eS = null, flows = [], flowSig = '', expDay = 0;
  const qtf = () => tf === 'line' ? '300' : tf;
  const toB = a => ({ time: a[0], open: a[1], high: a[2], low: a[3], close: a[4] });
  const toS = b => tf === 'line' ? { time: b.time, value: b.close } : b;
  function bucketOf(s, q) {                                 // 한국 시각 초 → 봉 시작(주봉 = 월요일 0시, 월봉 = 1일 0시) — tweb 과 같은 규칙
    if (q === 'W') { const d = Math.floor(s / 86400); return (d - (d + 3) % 7) * 86400; }
    if (q === 'M') { const d = new Date(s * 1000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000; }
    return s - s % +q;
  }
  function nextOf(b, q) {
    if (q === 'W') return b + 7 * 86400;
    if (q === 'M') { const d = new Date(b * 1000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000; }
    return b + +q;
  }
  function tLabel(t) {
    const d = new Date(t * 1000), md = `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    if (tf === 'M') return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
    if (tf === '86400' || tf === 'W') return `${String(d.getUTCFullYear()).slice(2)}-${md}`;
    return `${md} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  }

  const chart = LW.createChart($('chart'), {
    autoSize: true,
    layout: { background: { type: LW.ColorType.Solid, color: COL.card }, textColor: COL.sub, fontSize: 11, fontFamily: FONT, attributionLogo: true },
    grid: { vertLines: { color: 'rgba(38,48,64,.5)' }, horzLines: { color: 'rgba(38,48,64,.5)' } },
    rightPriceScale: { borderColor: COL.line, scaleMargins: { top: 0.14, bottom: 0.08 } },
    timeScale: {
      borderColor: COL.line, timeVisible: true, secondsVisible: false, rightOffset: 3, barSpacing: 8, minBarSpacing: 0.5,
      shiftVisibleRangeOnNewBar: false,                    // 새 봉이 와도 보던 자리 그대로(BN 화면과 같게)
      tickMarkFormatter: (t, type) => {
        const d = new Date(t * 1000);
        if (type === LW.TickMarkType.Year) return String(d.getUTCFullYear());
        if (type === LW.TickMarkType.Month) return `${d.getUTCMonth() + 1}월`;
        if (type === LW.TickMarkType.DayOfMonth) return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
        return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
      },
    },
    crosshair: { mode: LW.CrosshairMode.Normal,
      vertLine: { color: '#5B6B80', width: 1, style: LW.LineStyle.Dashed, labelBackgroundColor: '#243041' },
      horzLine: { color: '#5B6B80', width: 1, style: LW.LineStyle.Dashed, labelBackgroundColor: '#243041' } },
    localization: { locale: 'ko-KR', priceFormatter: v => usd(v), timeFormatter: tLabel },
    handleScroll: { vertTouchDrag: false },
  });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => chart.applyOptions({ layout: { fontFamily: FONT } }));

  function mkSeries() {
    const kind = tf === 'line' ? 'L' : 'C';
    if (kind !== sKind) {
      if (series) chart.removeSeries(series);
      series = kind === 'L'
        ? chart.addSeries(LW.AreaSeries, { lineColor: COL.brand, lineWidth: 2, topColor: 'rgba(45,212,191,.20)', bottomColor: 'rgba(45,212,191,.01)',
                                            priceLineVisible: true, lastValueVisible: true, crosshairMarkerRadius: 3 })
        : chart.addSeries(LW.CandlestickSeries, { upColor: COL.up, downColor: COL.down, borderUpColor: COL.up, borderDownColor: COL.down,
                                                  wickUpColor: COL.up, wickDownColor: COL.down });
      sKind = kind;
    }
    if (!pS) {                                              // BN 과 같은 두 선: 원금(회색 점선 계단, 세로 범위엔 안 넣음) · 기대(주황 긴 점선)
      pS = chart.addSeries(LW.LineSeries, { color: COL.prin, lineWidth: 1, lineStyle: LW.LineStyle.Dotted, lineType: LW.LineType.WithSteps, title: '원금',
                                            priceLineVisible: false, lastValueVisible: true, crosshairMarkerVisible: false, autoscaleInfoProvider: () => null });
      eS = chart.addSeries(LW.LineSeries, { color: COL.exp, lineWidth: 1, lineStyle: LW.LineStyle.LargeDashed, title: '기대',
                                            priceLineVisible: false, lastValueVisible: true, crosshairMarkerVisible: false });
    }
  }
  // 봉마다 원금 = 그 봉이 끝날 때(지금보다 늦으면 지금)까지 입출금 합 · 기대 = 입출금마다 그때부터 하루 expDay 씩 불린 값의 합(BN '기대'와 같은 방식)
  function linePt(b, now) {
    const te = Math.min((nextOf(b.time, qtf()) - KST) * 1000, now);
    let p = 0, e = 0, any = false;
    for (const [t, x] of flows) {
      if (t > te) break;
      any = true; p += x; e += x * Math.pow(1 + expDay, (te - t) / 864e5);
    }
    return any ? [{ time: b.time, value: p }, { time: b.time, value: e }] : null;
  }
  function drawLines() {
    if (!pS) return;
    const now = st && st.server_time ? st.server_time : Date.now();
    const P = [], E = [];
    if (flows.length) for (const b of bars) { const r = linePt(b, now); if (r) { P.push(r[0]); E.push(r[1]); } }
    pS.setData(P); eS.setData(E);
  }
  function setFlows(f, ed) {
    const nf = Array.isArray(f) ? f : [], ne = fin(ed) ? ed : 0, sig = JSON.stringify(nf) + '|' + ne;
    if (sig === flowSig) return;
    flowSig = sig; flows = nf; expDay = ne;
    if (chartOn && series) drawLines();
  }
  let viewWant = false, userMoved = false;
  function defView() {                                      // 처음 보기 = 마지막 36봉(선은 5분 점 하루치) + 오른쪽 3칸
    const n = bars.length;
    if (!n) return;
    if (chart.timeScale().width() < 50) { viewWant = true; return; }   // 탭이 막 열려 차트 크기가 아직 0 — 크기가 생기면 그때
    viewWant = false; userMoved = false;
    chart.timeScale().setVisibleLogicalRange({ from: n - (tf === 'line' ? NVIS_LINE : NVIS), to: n - 1 + 3 });
  }
  for (const ev of ['pointerdown', 'touchstart', 'wheel']) $('chart').addEventListener(ev, () => { userMoved = true; }, { passive: true });
  new ResizeObserver(() => { if (viewWant) requestAnimationFrame(defView); }).observe($('chart'));
  function draw(reset) {
    mkSeries();
    series.setData(bars.map(toS));
    drawLines();
    $('chEmpty').style.display = bars.length ? 'none' : 'flex';
    if (reset) defView();
    legend(null);
  }
  function upsert(b) {                                      // 마지막 봉 고치기 또는 새 봉(보던 자리는 그대로)
    if (!series || !bars.length) return;
    const L = bars[bars.length - 1];
    if (b.time < L.time) return;
    if (b.time === L.time) bars[bars.length - 1] = b; else bars.push(b);
    series.update(toS(b));
    if (pS && flows.length) {
      const r = linePt(b, st && st.server_time ? st.server_time : Date.now());
      if (r) { pS.update(r[0]); eS.update(r[1]); }
    }
  }
  function tick(eq, now) {                                  // 5초마다 마지막 봉을 지금 자본으로(새 칸이면 새 봉)
    if (!chartOn || !series || !bars.length || !fin(eq) || eq <= 0) return;
    const q = qtf(), b = bucketOf(Math.floor(now / 1000) + KST, q), L = bars[bars.length - 1];
    if (b === L.time) upsert({ time: b, open: L.open, high: Math.max(L.high, eq), low: Math.min(L.low, eq), close: eq });
    else if (b === nextOf(L.time, q)) upsert({ time: b, open: L.close, high: Math.max(L.close, eq), low: Math.min(L.close, eq), close: eq });
    if (!$('lg').dataset.hover) legend(null);
  }
  async function loadBars() {
    const g = ++gen;
    oldBusy = false;
    const em = $('chEmpty');
    if (!bars.length) { em.textContent = '불러오는 중…'; em.style.display = 'flex'; }
    try {
      const j = await get(`api/equity?tf=${qtf()}&limit=${tf === 'line' ? LIMIT_LINE : LIMIT}`);
      if (g !== gen) return;
      bars = (j.bars || []).map(toB); more = !!j.more; barsAt = Date.now();
      draw(true);
      em.textContent = '자산 기록 없음';
    } catch (e) { if (g === gen && !bars.length) em.textContent = '불러오지 못함'; }
  }
  async function loadOlder() {
    if (oldBusy || !more || !bars.length) return;
    oldBusy = true;
    const g = gen;
    try {
      const j = await get(`api/equity?tf=${qtf()}&before=${bars[0].time}&limit=${tf === 'line' ? LIMIT_LINE : LIMIT}`);
      if (g !== gen) return;
      const add = (j.bars || []).map(toB).filter(b => b.time < bars[0].time);
      more = !!j.more;
      if (add.length) {                                     // 앞에 붙인 만큼 봉 번호가 밀림 — 보던 자리를 그대로 다시 맞춤
        const vr = chart.timeScale().getVisibleLogicalRange();
        bars = add.concat(bars);
        draw(false);
        if (vr) chart.timeScale().setVisibleLogicalRange({ from: vr.from + add.length, to: vr.to + add.length });
      }
    } catch (e) { /* 다음에 옮길 때 다시 */ } finally { if (g === gen) oldBusy = false; }
  }
  async function pollBars() {
    if (!bars.length) return loadBars();
    const g = gen;
    try {
      const j = await get(`api/equity?tf=${qtf()}&since=${bars[bars.length - 1].time}`);
      if (g !== gen) return;
      for (const a of j.bars || []) upsert(toB(a));
      barsAt = Date.now();
    } catch (e) { /* 상태 줄이 알림 */ }
  }
  chart.timeScale().subscribeVisibleLogicalRangeChange(r => {     // 왼쪽 끝 40봉 안으로 오면 앞 봉을 더 받음
    if (r && r.from < 40 && userMoved && !viewWant && chart.timeScale().width() >= 50) loadOlder();   // 사용자가 옮겼을 때만
  });

  function legend(p) {
    const el = $('lg');
    if (!series) { el.innerHTML = ''; return; }
    const hover = p && p.time !== undefined;
    if (hover) el.dataset.hover = '1'; else delete el.dataset.hover;
    let d = hover ? p.seriesData.get(series) : null;
    if (!d) { const a = series.data(); d = a.length ? a[a.length - 1] : null; }
    if (!d) { el.innerHTML = ''; return; }
    let h = `<span class="t">${tLabel(d.time)}</span>`;
    if (d.open !== undefined) {
      const ch = d.open ? (d.close / d.open - 1) * 100 : 0;
      h += `<span class="${cls(ch)}">${sPct(ch)}</span><br>시<b>${usd(d.open)}</b>고<b>${usd(d.high)}</b>저<b>${usd(d.low)}</b>종<b>${usd(d.close)}</b>`;
    } else h += `<b class="v0">${usd(d.value)}</b>`;
    el.innerHTML = h;
  }
  chart.subscribeCrosshairMove(legend);
  $('chart').addEventListener('dblclick', defView);
  for (const b of $('tfSeg').children) b.setAttribute('aria-pressed', String(b.dataset.tf === tf));
  for (const b of $('tfSeg').querySelectorAll('button')) b.addEventListener('click', () => {
    if (tf === b.dataset.tf) return;
    tf = b.dataset.tf;
    for (const x of $('tfSeg').children) {
      x.classList.toggle('on', x === b);
      x.setAttribute('aria-pressed', String(x === b));
    }
    bars = []; more = false;
    if (series) series.setData([]);
    if (pS) { pS.setData([]); eS.setData([]); }
    loadBars();
  });

  // ---- 탭(주소 #이름 — 새로고침해도 그 탭) ----
  const TABS = ['overview', 'assets', 'positions', 'history', 'records'];
  let cur = 'overview';
  function showTab() {
    const t = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'overview';
    cur = t;
    for (const a of document.querySelectorAll('.tabs a')) { const on = a.dataset.tab === t; a.classList.toggle('on', on); a.setAttribute('aria-selected', on); }
    for (const id of TABS) $('p-' + id).hidden = id !== t;
    if (t === 'assets') {
      chartOn = true;
      if (!bars.length) loadBars(); else if (Date.now() - barsAt > 60e3) pollBars();
    }
    if ((t === 'history' || t === 'records') && Date.now() - trAt > 30e3) pollTrades();
    window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', showTab);

  // ---- 돌리기(탭이 숨으면 쉼, 돌아오면 바로 읽음) ----
  const timers = [];
  function start() {
    stop();
    pollState();
    if (cur === 'history' || cur === 'records') pollTrades();
    else if (!trAt) timers.push(setTimeout(pollTrades, 1500));
    if (cur === 'assets' && bars.length) pollBars();
    timers.push(setInterval(pollState, 5000),
                setInterval(() => { if (cur === 'history' || cur === 'records') pollTrades(); }, 30000),
                setInterval(() => { if (cur === 'assets') pollBars(); }, 60000));
  }
  function stop() { while (timers.length) { const x = timers.pop(); clearInterval(x); clearTimeout(x); } }
  document.addEventListener('visibilitychange', () => document.hidden ? stop() : start());
  setInterval(() => { if (lastOk && Date.now() - lastOk > 20000) status('err', `${Math.round((Date.now() - lastOk) / 1000)}초째 응답 없음`); }, 5000);
  showTab();
  start();
})();
