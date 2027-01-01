import {
  type Ctx,
  type Env,
  bad,
  json,
  safe,
  missingEnv,
  getSession,
  intervalSecFromCode,
  BOT_USER_IDS,
  type PendingRow,
  type PositionRow,
  type D1PreparedStatement,
  type D1Result,
  feeRateOf,
  feeAccrualStmts,
  isVirtualSymbol,
  vipOf,
  sizeEps,
  roundVirtual,
  virtualTick,
  VIRTUAL_PRICE_MIN,
  VIRTUAL_PRICE_MAX,
  positionAddStmts,
  positionClaimStmt,
  pendingClaimStmt,
  guardStmt,
  guardedBatch,
  guardedBatchResults,
  heldPositions,
  splitHeld,
  netCutOf,
  netCutUpnl,
  orderRowStmt,
} from '../_shared';
import { autoWritesBlocked, meterStmt, meterReadStmt, meterStale, primeMeter } from '../_budget';
import {
  type CoinRow,
  COIN_COLS,
  coinOf,
  coinRows,
  coinsStale,
  coinsStmt,
  ensureCoins,
  freezeCoins,
  isOpenCoin,
  needsFreeze,
  noteCoin,
  primeCoins,
} from '../_coins';

/**
 * 가상 코인(OX/USDT 등) — 외부 시세가 없어 이 파일의 봇이 체결가를 만든다. 그 외에는 실제 38종과
 * 완전히 동일하게 `order.ts` 를 통해 레버리지 롱/숏으로 거래된다(functions/_shared.ts fetchPrice 참고).
 * 이 파일은 유저 액션이 아니라 두 가지만 담당한다:
 *   - GET /api/spot?pair=..            — 호가창/체결내역 "표시용" 데이터(로그인만 확인, 유저별 데이터 없음)
 *   - GET /api/spot?pair=..&candles=1  — OHLCV 캔들
 *   - runMarketMaker()                 — 봇 유저 2명이 합성 시세·호가·체결 테이프를 만드는 엔진(cron/ 이 주기 호출).
 *
 * ⚠ **페어는 전부 인자로 흐른다**(2026-07-31, 예전엔 `const PAIR='OXUSDT'` 모듈 상수였다). 봇 상태·호가
 * 사다리·캔들·체결 테이프는 전부 pair 로 키가 잡혀 있다. 코인 목록은 `spot_bot_state` 의 행 자체이고(§ _coins.ts,
 * 2027-01-01) 운영자가 화면에서 늘리고 줄인다 — **행이 없으면 그 코인은 없는 것**이다. 새 코드를 쓸 땐
 * 절대 심볼을 하드코딩하지 말 것 — 그 순간 그 경로만 OX 전용이 되어 조용히 갈라진다.
 */
const EPS = 1e-9; // 부동소수점 잔여수량 판정 오차
// 호가창에 내려보내는 가격대 수 = 클라 표시 개수 상한(설정 5~50, `useChartStore.bookRows`)과 같은 값.
// ⚠ 클라가 이보다 많이 그리려 하면 그만큼은 빈 채로 남으므로 표시 상한을 올릴 땐 여기도 같이 올릴 것.
// 봇 사다리·유저 지정가를 메모리에서 합친 뒤 자르는 것이라 이 값을 올려도 D1 읽기·쓰기는 안 늘어난다.
const BOOK_LIMIT = 50;
// 가상 코인 최소 호가 단위 = **유효숫자 4자리**(가격대에 따라 틱이 10배씩 바뀐다: 0.9234→0.0001,
// 0.002434→0.000001, 123.4→0.1 — `_shared.roundVirtual`). 봇 기준가/호가/체결가를 전부 이 틱에
// 스냅해서, 실제 코인처럼 정해진 자릿수 이상으로는 호가·체결이 생기지 않게 한다.
// ⚠ 틱이 절대값이 아니라 가격 비례이므로, **가격 격자·자석 간격 같은 상수도 절대값으로 쓰면 안 된다**
// (0.05 같은 값은 가격이 1 근처일 때만 맞는다) — 전부 아래처럼 "틱 몇 개"로 표현할 것.
const roundOx = roundVirtual;

export function onRequestGet({ request, env }: Ctx): Promise<Response> {
  return safe(async () => {
    const envErr = missingEnv(env);
    if (envErr) return bad(envErr, 500);
    const sess = await getSession(request, env);
    if (!sess) return bad('unauthorized', 401);

    const url = new URL(request.url);
    // 심볼 선택기의 가상 코인 현재가·24h 변동 — **전 코인 한 요청**(2026-11-20, § loadVirtualStats). 봇은 굴리지 않는다.
    if (url.searchParams.get('stats')) return json({ stats: await loadVirtualStats(env) });
    const reqPair = url.searchParams.get('pair') ?? '';
    if (!isVirtualSymbol(reqPair)) return bad('알 수 없는 페어');
    await ensureCoins(env, reqPair);
    const coin = coinOf(reqPair);
    if (!coin) return bad('알 수 없는 페어');
    // 상장 전·상폐된 코인(§ _coins.ts)엔 시장이 없다 — 봇을 굴리지 않고 빈 값만.
    if (!isOpenCoin(coin)) {
      return json(url.searchParams.get('candles') ? { candles: [], more: false } : { book: { bids: [], asks: [] }, trades: [] });
    }

    // ⚠ **캔들 조회는 마켓메이커를 굴리지 않는다**(2026-07-31). 예전엔 이 핸들러에 들어오면 종류 구분 없이
    // 봇을 한 틱 돌렸는데, 캔들은 차트가 읽어가는 조회일 뿐 시장을 움직일 이유가 없다. 그리고 가상 코인이
    // 둘이 된 뒤로 **심볼 드롭다운이 코인마다 24h 변동률용 캔들을 5초 주기로 긁으므로**(SymbolSelect),
    // 그대로 두면 드롭다운을 열어둔 것만으로 코인 수 × 요청 수만큼 봇이 돌아간다(코인 수에 비례해 늘어나는
    // 바로 그 낭비). 시장 클럭은 호가창 폴링(useSpotPoll → 아래 loadSpotMarket 경로)만 담당한다 —
    // 지금 보고 있는 코인은 그 폴링이 1초 주기로 돌므로 체결 지연도 그대로다.
    const wantCandles = url.searchParams.get('candles');
    let tickCtx: TickCtx | undefined; // 봇 틱이 이미 읽은 스냅샷(§ TickCtx) — 아래 호가창이 재사용
    if (!wantCandles) {
      try {
        tickCtx = await runMarketMaker(env, reqPair);
      } catch (e) {
        // 봇 실패가 유저 요청을 막으면 안 되지만(다음 폴링에서 재시도), ⚠ 조용히 삼키면 봇이 몇 시간째
        // 죽어 있어도 아무도 모른다 — 실제로 배치 문장 수 초과로 호가가 안 깔리는데 화면상 멀쩡해 보여
        // 원인을 찾는 데 한참 걸렸다. 최소한 로그는 남긴다(wrangler tail / 대시보드에서 확인 가능).
        console.error(`[ox64] runMarketMaker(${reqPair}) failed:`, e instanceof Error ? e.message : e);
      }
    }

    if (wantCandles) {
      const interval = url.searchParams.get('interval') || '1m';
      const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 500));
      const endTime = Number(url.searchParams.get('endTime')) || undefined;
      // `more` = 더 오래된 봉이 있을 수 있다(과거 페이지가 원본 행 상한에 닿았다 — § SRC_ROW_CAP). 클라가 "끝"을 판정하는 근거.
      return json(await loadSpotCandlesPage(env, reqPair, interval, limit, endTime));
    }

    return json(await loadSpotMarket(env, sess.uid, reqPair, tickCtx));
  });
}

// ── 영속 캔들(차트 히스토리 영구 보존) ────────────────────────────────
// ⚠ 예전엔 캔들을 매 요청마다 "최신 spot_trades 5000건"을 버킷팅해서 만들었다 — 총 거래가 5000건을
// 넘으면 오래된 거래가 읽기 창 밖으로 밀려나 옛 캔들이 통째로 사라지고(특히 큰 인터벌은 몇 봉밖에
// 안 남음), "시간이 지나면 차트 데이터가 지워지는" 문제가 있었다. 이제 모든 체결(봇 합성체결·유저
// 매칭체결·recordVirtualFill)이 candleUpsertStmts 로 인터벌별 집계 캔들을 spot_candles 에 누적 upsert 하고,
// 차트는 그 테이블에서 읽는다 → 거래가 아무리 쌓여도 히스토리가 영구 보존되고, 읽기도 인터벌+버킷
// 인덱스로 필요한 만큼만 가져와 가볍다. 1s(및 <60s)만 예외로 영속화하지 않고(단기 조회 전용, 영속
// 저장은 낭비) 최신 거래 버킷팅으로 처리한다.
// ⚠ **저장은 1m/1h/1d 세 종류만** 한다(2026-07-31). 예전엔 15종을 전부 upsert 해서 체결 한 묶음마다
// 15문장이 나갔는데, 봇이 분당 12틱 이상 영구히 도니 그것만으로 하루 29만 write 였다. 나머지 인터벌
// (3m/5m/15m/30m, 2h/4h/6h/8h/12h, 3d/1w/1M)은 전부 이 셋의 **정수배**라 조회할 때 굴려서(rollup) 만들면
// 값이 정확히 같다 — 저장할 이유가 없다. 셋을 고른 기준: 각 그룹의 최소 단위여야 그 그룹 전체를 덮는다.
const PERSIST_INTERVALS: readonly [string, number][] = [
  ['1m', 60],
  ['1h', 3600],
  ['1d', 86400],
];

/** 한 묶음의 체결(OHLCV)을 모든 영속 인터벌의 캔들에 반영하는 upsert 문장들.
 * 버킷이 없으면 새로 만들고, 있으면 시각을 비교해 open/close 를 골라 넣고 high/low/volume 을 누적한다.
 * 모든 유저 체결 경로가 이 문장들을 같은 batch 에 함께 넣어 차트 히스토리를 영구 보존한다.
 * ⚠ 여기 넘기는 값은 반드시 같은 batch 에서 테이프에 붙이는 프린트들(§ userTapeStmt)과 일치해야 한다 — 어긋나면
 * 캔들과 체결내역이 서로 다른 시장을 보여주게 된다(마켓메이커 한 틱은 여러 건을 찍으므로 그 묶음의
 * OHLC 를 그대로 넘긴다). now 가 과거면 이미 마감된 봉이 변조되므로 항상 현재 이후 시각일 것.
 * 이 경로는 유저 체결(한 순간에 끝난다)이라 시가·종가 시각이 둘 다 now 다. */
function candleUpsertStmts(env: Env, pair: string, bar: CandleBar, now: number): D1PreparedStatement[] {
  return PERSIST_INTERVALS.map(([code, sec]) => {
    const bucket = Math.floor(now / (sec * 1000)) * (sec * 1000);
    return env.DB.prepare(CANDLE_UPSERT_SQL).bind(pair, code, bucket, bar.open, bar.high, bar.low, bar.close, bar.volume, now, now, bar.buy, bar.sell);
  });
}

/** 한 묶음 체결의 OHLCV + **테이커 방향별 거래량**(buy+sell = volume). 방향별 몫은 24시간 체결강도
 * (매수 체결량 ÷ 매도 체결량, 클라 OrderBook)의 원본이다 — 실제 코인은 거래소(바이낸스 봉의 taker buy volume,
 * 빗썸 24H 시세)에서 받고, 가상 코인은 이 칸이 유일한 출처다. ⚠ 새 체결 경로는 테이프에 찍는 taker 라벨과
 * 같은 쪽으로 넣을 것(`sideVol`). */
type CandleBar = { open: number; high: number; low: number; close: number; volume: number; buy: number; sell: number };
const sideVol = (side: 'buy' | 'sell', size: number) => (side === 'buy' ? { buy: size, sell: 0 } : { buy: 0, sell: size });

// ⚠ 누적 upsert 라 같은 버킷에 여러 번 써도 값이 맞는다(high/low 는 극값, volume 은 합). 이 성질 덕에
// "봇은 버킷이 닫힐 때 자기 몫을 한 번에" / "유저 체결은 그때그때" 따로 써도 결과가 정확히 합쳐진다.
//
// ⚠⚠ **open/close 는 "먼저 쓴 쪽"이 아니라 "먼저 체결된 쪽"이 이긴다**(2026-09-02 버그 수정).
// 예전엔 `open` 을 ON CONFLICT 에서 아예 건드리지 않아 **그 버킷에 먼저 INSERT 한 쪽이 시가를 가졌다**.
// 그건 봇이 틱마다 테이블을 쓰던 시절엔 맞는 근사였지만(봇이 초당 몇 번 도니 거의 항상 봇이 먼저였다),
// 2026-08-14 에 봇 캔들을 live_json 에 모았다가 **버킷이 닫힐 때만** flush 하게 바꾸면서 그 전제가 무너졌다 —
// 진행 중인 버킷엔 봇의 행이 아예 없으므로 **유저 체결이 항상 첫 INSERT**가 되고, 그 버킷의 시가가 통째로
// 유저의 체결가(시장가 walking 이라 슬리피지 포함)로 덮였다. 1m 뿐 아니라 1h·1d 도 같이 오염되고
// (그것들이 5m/4h 롤업의 원본이다), flush 가 open 을 안 건드리므로 그 오차가 **영구히 남았다**.
// 진짜 불변식은 "open = 그 버킷의 가장 이른 체결가 / close = 가장 늦은 체결가" 이고, 그걸 쓰는 주체가
// 둘(봇 flush / 유저 체결)이라 **시각을 같이 써야만** 가릴 수 있다 — 그게 open_at/close_at 이다.
// (컬럼을 늘려도 인덱스가 안 늘어 **쓰기 행 수는 그대로**다, §6 과금 모델.)
// ⚠ 마이그레이션 전 행은 open_at=0 이라 새 쓰기가 open 을 못 이긴다(= 예전 동작 유지). 배포 시점에
// 진행 중이던 버킷 하나만 해당되고 그 뒤로는 자연히 해소된다.
const CANDLE_UPSERT_SQL = `INSERT INTO spot_candles (pair, interval, bucket, open, high, low, close, volume, open_at, close_at, buy_volume, sell_volume) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(pair, interval, bucket) DO UPDATE SET
         open = CASE WHEN excluded.open_at < spot_candles.open_at THEN excluded.open ELSE spot_candles.open END,
         open_at = MIN(spot_candles.open_at, excluded.open_at),
         high = MAX(spot_candles.high, excluded.high),
         low = MIN(spot_candles.low, excluded.low),
         close = CASE WHEN excluded.close_at >= spot_candles.close_at THEN excluded.close ELSE spot_candles.close END,
         close_at = MAX(spot_candles.close_at, excluded.close_at),
         volume = spot_candles.volume + excluded.volume,
         buy_volume = CASE WHEN excluded.buy_volume IS NULL THEN spot_candles.buy_volume ELSE COALESCE(spot_candles.buy_volume, 0) + excluded.buy_volume END,
         sell_volume = CASE WHEN excluded.sell_volume IS NULL THEN spot_candles.sell_volume ELSE COALESCE(spot_candles.sell_volume, 0) + excluded.sell_volume END`;

// ── 진행 중(안 닫힌) 캔들 버킷 = spot_bot_state.live_json (2026-08-14, § D1 예산) ─────────────
// 봇은 초당 몇 번씩 도는데 그때마다 같은 1m/1h/1d 버킷을 다시 쓰는 건 "매 틱 갈아엎히는 집계"를 행으로
// 들고 있는 것이다(사다리·테이프와 정확히 같은 실수). 여기 누적했다가 **버킷이 닫힐 때만** 테이블로
// 넘긴다 → 1m 은 분당 1행, 1h 은 시간당 1행. 진행 중 버킷은 loadSpotCandles 가 읽을 때 붙여주므로
// 차트의 마지막 봉은 예전과 똑같이 실시간으로 움직인다.
/** 영속 캔들 한 행(읽기 경로). open_at/close_at 은 시가·종가가 찍힌 시각 — 진행 중 버킷을 병합할 때
 * "봇과 유저 중 누가 먼저/나중에 찍었나"를 가리는 데 쓴다(§ CANDLE_UPSERT_SQL). */
interface CandleRow {
  bucket: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  open_at: number;
  close_at: number;
  buy_volume: number | null; // 테이커 방향별 거래량(§ CandleBar). NULL = 컬럼이 생기기 전의 봉
  sell_volume: number | null;
}

interface LiveBar {
  b: number; // 버킷 시작 시각(ms)
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  // 시가/종가가 **찍힌 시각**(§ CANDLE_UPSERT_SQL). 같은 버킷을 유저 체결도 쓰기 때문에, flush 할 때
  // "봇의 첫 틱이 유저 체결보다 빨랐나"를 이 값으로 가린다 — 없으면 먼저 INSERT 한 쪽이 시가를 가져간다.
  ot?: number;
  ct?: number;
  // 테이커 방향별 거래량(§ CandleBar). 옛 형식(없음)은 다음 틱부터 0 에서 센다 — 그 봉만 방향별 몫이 volume 보다 작다.
  bv?: number;
  sv?: number;
}
type LiveBars = Record<string, LiveBar>;

function parseLive(json: string | null | undefined): LiveBars {
  if (!json) return {};
  try {
    const v = JSON.parse(json) as LiveBars;
    if (!v || typeof v !== 'object') return {};
    // 손상된 항목은 조용히 버린다 — 진행 중 봉 하나를 잃을 뿐이고, 다음 틱이 새로 시작한다.
    const out: LiveBars = {};
    for (const [code, b] of Object.entries(v)) {
      if (!b || typeof b.b !== 'number' || typeof b.c !== 'number') continue;
      // 옛 형식(시각 없음)은 "버킷 시작 시각에 열렸다"로 본다 — 봇 틱은 버킷 맨 앞부터 도니 그게 맞고,
      // 다음 틱이 곧바로 실제 값으로 덮는다(ct 는 매 틱 갱신).
      out[code] = { ...b, ot: typeof b.ot === 'number' ? b.ot : b.b, ct: typeof b.ct === 'number' ? b.ct : b.b };
    }
    return out;
  } catch {
    return {};
  }
}

/** 이 틱의 OHLCV 를 진행 중 버킷들에 누적한다. 버킷이 넘어갔으면 닫힌 버킷을 돌려준다(= 테이블로 넘길 것). */
function accrueLive(live: LiveBars, bar: CandleBar, now: number): { code: string; bar: LiveBar }[] {
  const closed: { code: string; bar: LiveBar }[] = [];
  for (const [code, sec] of PERSIST_INTERVALS) {
    const bucket = Math.floor(now / (sec * 1000)) * (sec * 1000);
    const cur = live[code];
    if (!cur || cur.b !== bucket) {
      // ⚠ 과거 버킷일 때만 넘긴다 — 시계가 뒤로 가는 이상 상황에서 미래 버킷을 "닫힌 것"으로 쓰면
      // 이미 마감된 봉을 다시 건드리게 된다(§ 마감된 봉은 불변).
      if (cur && cur.b < bucket) closed.push({ code, bar: cur });
      live[code] = { b: bucket, o: bar.open, h: bar.high, l: bar.low, c: bar.close, v: bar.volume, ot: now, ct: now, bv: bar.buy, sv: bar.sell };
    } else {
      cur.h = Math.max(cur.h, bar.high);
      cur.l = Math.min(cur.l, bar.low);
      cur.c = bar.close;
      cur.v += bar.volume;
      cur.bv = (cur.bv ?? 0) + bar.buy;
      cur.sv = (cur.sv ?? 0) + bar.sell;
      cur.ct = now;
    }
  }
  return closed;
}

/** 닫힌 버킷을 영속 캔들 테이블로 넘기는 문장(버킷 시각을 그 버킷 것으로 그대로 쓴다).
 *
 * ⚠ `guard` 를 주면 "상태 행이 아직 우리가 읽은 그대로(last_run·ref_price·book_version)일 때만" 반영된다(§ runBotTicks 커밋).
 * 봇 커밋은 `last_run` 가드 하나로 선점과 커밋을 겸하는데, **D1 batch 는 조건부 UPDATE 가 0행이어도
 * 나머지 문장을 그대로 커밋한다**(§4 editLimit 교훈) — 가드를 커밋에만 달면 경합에서 진 쪽의 캔들이
 * 이겼을 쪽 위에 한 번 더 더해져 그 봉의 거래량이 부풀고, 1h/1d 버킷은 그 오차가 영구히 남는다.
 * volume 이 누적(합)이라 멱등이 아니기 때문이다. 그래서 같은 가드를 이 문장에도 건다.
 * ⚠ `INSERT ... SELECT ... ON CONFLICT` 는 파서가 ON 을 조인으로 볼 수 있어 **WHERE 절이 반드시**
 * 있어야 한다(SQLite 문서의 우회법) — 여기선 그 WHERE 가 곧 가드다. */
/** 봇 커밋의 가드 값 — 읽은 상태 행이 그대로일 때만 커밋·캔들 flush 가 반영된다(§ runBotTicks). */
interface BotCommitGuard {
  lastRun: number;
  ref: number;
  version: number;
  /** 읽을 때의 테이프 길이 — 그 사이 유저 체결이 테이프에 붙었으면(§ userTapeStmt) 이 커밋은 옛 테이프로 덮어쓰게 되므로 진다. */
  tapeLen: number;
}
function candleFlushStmt(env: Env, pair: string, code: string, b: LiveBar, guard?: BotCommitGuard): D1PreparedStatement {
  const ot = b.ot ?? b.b;
  const ct = b.ct ?? b.b;
  const bv = b.bv ?? null;
  const sv = b.sv ?? null;
  if (guard === undefined) return env.DB.prepare(CANDLE_UPSERT_SQL).bind(pair, code, b.b, b.o, b.h, b.l, b.c, b.v, ot, ct, bv, sv);
  return env.DB.prepare(CANDLE_FLUSH_GUARDED_SQL).bind(pair, code, b.b, b.o, b.h, b.l, b.c, b.v, ot, ct, bv, sv, pair, guard.lastRun, guard.ref, guard.version, guard.tapeLen);
}

const CANDLE_FLUSH_GUARDED_SQL = `INSERT INTO spot_candles (pair, interval, bucket, open, high, low, close, volume, open_at, close_at, buy_volume, sell_volume)
       SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM spot_bot_state WHERE id = ? AND last_run = ? AND ref_price = ? AND book_version = ? AND COALESCE(length(tape_json), 0) = ?)
       ON CONFLICT(pair, interval, bucket) DO UPDATE SET
         open = CASE WHEN excluded.open_at < spot_candles.open_at THEN excluded.open ELSE spot_candles.open END,
         open_at = MIN(spot_candles.open_at, excluded.open_at),
         high = MAX(spot_candles.high, excluded.high),
         low = MIN(spot_candles.low, excluded.low),
         close = CASE WHEN excluded.close_at >= spot_candles.close_at THEN excluded.close ELSE spot_candles.close END,
         close_at = MAX(spot_candles.close_at, excluded.close_at),
         volume = spot_candles.volume + excluded.volume,
         buy_volume = CASE WHEN excluded.buy_volume IS NULL THEN spot_candles.buy_volume ELSE COALESCE(spot_candles.buy_volume, 0) + excluded.buy_volume END,
         sell_volume = CASE WHEN excluded.sell_volume IS NULL THEN spot_candles.sell_volume ELSE COALESCE(spot_candles.sell_volume, 0) + excluded.sell_volume END`;

/** 방향별 거래량 합산 — NULL(방향 정보 없음)끼리면 NULL 을 유지한다(SQL 의 CASE 와 같은 규칙). */
function addVol(a: number | null | undefined, b: number | null | undefined): number | null {
  return a == null && b == null ? null : (a ?? 0) + (b ?? 0);
}

// ── 닫힌 1분봉 묶음(2026-11-20, § D1 예산) ───────────────────────────────────────────────────────────
// ⚠⚠ 왜: 봇이 닫힌 1분봉을 **분마다 `spot_candles` 한 행**으로 넘기던 것이 쓰기의 가장 큰 덩어리였다. 새 행은 2행(행 1 +
// PK 인덱스 1)이라 코인 하나가 아무도 안 봐도 하루 2,880행 — prod 실측 7일에 이 문장이 39,996행으로 전체 쓰기(77,251)의 52%,
// 아무도 없는 날 쓰기(하루 ~9,600행)의 60% 였다. 그런데 1분봉을 "분마다 한 행"으로 둘 이유가 없다(읽는 쪽은 늘 구간으로 읽는다).
// 그래서 닫힌 1분봉은 상태 행의 `pack_json` 에 모았다가(매 커밋 어차피 쓰는 그 1행이라 쓰기 0) 그 시간이 끝나면 **한 시간치를
// `spot_candle_packs` 한 행으로** 넘긴다 → 코인당 하루 2,880행 → 48행. 읽기도 준다(1분봉 500개 = 500행 → 9행), DB 도 봉당
// ~150B → ~75B 로 덜 자란다(무료 플랜 500MB — 1분봉이 DB 의 거의 전부다).
// ⚠ 유저 체결은 예전 그대로 `spot_candles` 에 분 단위 행으로 upsert 한다(체결이 있을 때만 드니 양이 적다). 그래서 1분봉의 출처는
//   넷이다: ①분 단위 행(유저 체결 + 묶음 이전의 옛 봇 봉) ②묶음 테이블 ③대기 묶음(`pack_json`) ④진행 중 봉(`live_json`).
//   `assembleSourceBars` 가 넷을 **같은 규칙**(§ CANDLE_UPSERT_SQL — 시가·종가는 찍힌 시각으로, 고저는 극값, 거래량은 합)으로 합친다.
// ⚠ 1h·1d 는 묶지 않는다(코인당 하루 50행 — 묶을 값이 아니다). 묶는 인터벌은 `PACK_SRC` 하나.
// 형식(한 봉): [분 번호(= 버킷 ÷ 60000), 시가, 고가, 저가, 종가, 거래량, 시가 시각 − 버킷(ms), 종가 시각 − 버킷(ms), 매수량, 매도량]
// 여러 봉은 **바깥 대괄호 없이** 쉼표로 잇는다 — 그래야 SQL 이 `||` 로 덧붙일 수 있다(§ PACK_FLUSH_SQL). 읽을 땐 `[` `]` 로 감싼다.
const PACK_SRC = '1m';
const PACK_SRC_MS = 60_000;
const PACK_MS = 3_600_000; // 묶음 하나 = 한 시간(1분봉 60개 ≈ 4KB — 상태 행에 얹어 매 커밋 다시 써도 가볍다)
const PACK_BARS = PACK_MS / PACK_SRC_MS;
const packBucketOf = (ms: number) => Math.floor(ms / PACK_MS) * PACK_MS;

// ── 1분봉 보관 기간(2026-11-20) ────────────────────────────────────────────────────────────────────────
// 1분봉(과 그걸 굴려 만드는 3m·5m·15m·30m)은 **최근 90일만** 보여 주고, 그보다 오래된 건 정각마다 지운다(1h·1d 는 영구 — 하루 25행).
// 묶음 한 행 = 한 시간치라 지우는 값이 한 시간에 행 하나(쓰기 2)뿐이다. 목적은 DB(무료 500MB)가 코인 수에 비례해 끝없이 자라지 않게
// 하는 것 — 90일이면 코인당 ~10MB 에서 멈춘다.
// ⚠ 묶음 이전(`PACK_START_MS` 앞)의 옛 1분 행(봇 봉 ~34만 행·~50MB)은 **지우지 않고 읽기에서만 숨긴다** — 행 하나를 지우는 데도
// 쓰기 2(행 + PK 인덱스)라 다 지우면 ~68만 쓰기(하루 한도의 7배)다. 더는 늘지 않는 고정 용량이라 둔다. DB 가 모자라면 그때
// `DELETE FROM spot_candles WHERE pair=? AND interval='1m' AND bucket < ?` 를 며칠에 걸쳐 시간 조각으로(하루 수만 행 이하).
export const RETAIN_1M_MS = 90 * 86_400_000;
const PACK_START_MS = Date.parse('2026-11-20T00:00:00Z');
/** 1분봉을 보여 주는 하한(정각 정렬 — 3m~30m 목표 봉이 이 경계에 걸치지 않게). */
export const retainFloor = (now: number) => packBucketOf(now - RETAIN_1M_MS);

export function encodePackBar(b: LiveBar): string {
  return JSON.stringify([b.b / PACK_SRC_MS, b.o, b.h, b.l, b.c, b.v, (b.ot ?? b.b) - b.b, (b.ct ?? b.b) - b.b, b.bv ?? null, b.sv ?? null]);
}

/** 묶음 텍스트 → 봉 배열. 깨진 항목은 버린다(그 봉만 빈다 — 텍스트 전체가 깨졌으면 빈 배열). */
export function parsePack(text: string | null | undefined): LiveBar[] {
  if (!text) return [];
  let arr: unknown;
  try {
    arr = JSON.parse(`[${text}]`);
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const out: LiveBar[] = [];
  for (const a of arr) {
    if (!Array.isArray(a) || !num(a[0]) || !num(a[1]) || !num(a[2]) || !num(a[3]) || !num(a[4])) continue;
    const b = a[0] * PACK_SRC_MS;
    const bar: LiveBar = { b, o: a[1], h: a[2], l: a[3], c: a[4], v: num(a[5]) ? a[5] : 0, ot: b + (num(a[6]) ? a[6] : 0), ct: b + (num(a[7]) ? a[7] : 0) };
    if (num(a[8])) bar.bv = a[8];
    if (num(a[9])) bar.sv = a[9];
    out.push(bar);
  }
  return out;
}

/** 대기 묶음에 이번에 닫힌 봉을 붙이고, **다 끝난 시간**의 봉을 시간별로 떼어 낸다(= 테이블로 넘길 것).
 * "다 끝난 시간" = 진행 중인 1분봉(`liveBucket`)이 속한 시간보다 앞 — 그 시간의 1분봉은 전부 닫혔다. ⚠ 벽시계가 아니라 진행 중
 * 봉으로 가른다: 봉은 다음 체결이 올 때 닫히므로(한산하면 정각을 넘겨서) 벽시계로 가르면 59분 봉만 뒤늦게 따로 넘어가 그 시간에
 * 문장이 둘 든다. 맨 앞 봉이 아직 진행 중인 시간이면 텍스트를 풀지 않고 그대로 이어 붙인다(가장 흔한 경로 — 한 시간에 59번). */
export function advancePack(
  text: string | null | undefined,
  closed: LiveBar[],
  liveBucket: number,
): { pending: string | null; flush: { bucket: number; bars: string }[] } {
  const add = closed.map(encodePackBar).join(',');
  const all = text ? (add ? `${text},${add}` : text) : add;
  if (!all) return { pending: null, flush: [] };
  const liveHour = packBucketOf(liveBucket);
  const first = Number(all.slice(1, all.indexOf(','))) * PACK_SRC_MS; // 맨 앞 봉의 버킷 — 봉은 닫힌 순서(시간순)로 붙는다
  if (Number.isFinite(first) && packBucketOf(first) >= liveHour) return { pending: all, flush: [] };
  const groups = new Map<number, string[]>();
  const keep: string[] = [];
  for (const b of parsePack(all)) {
    const hour = packBucketOf(b.b);
    if (hour >= liveHour) keep.push(encodePackBar(b));
    else {
      const g = groups.get(hour);
      if (g) g.push(encodePackBar(b));
      else groups.set(hour, [encodePackBar(b)]);
    }
  }
  return {
    pending: keep.length ? keep.join(',') : null,
    flush: [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([bucket, bars]) => ({ bucket, bars: bars.join(',') })),
  };
}

// ⚠ 같은 시간의 묶음이 이미 있으면 **뒤에 덧붙인다**(봉을 덮지 않는다) — 시계가 뒤로 간 틱이 같은 분을 한 번 더 닫으면 그 시간의
// 묶음이 두 번 넘어올 수 있고, 두 조각은 서로 다른 체결 묶음이다(§ CANDLE_UPSERT_SQL 이 volume 을 더하는 것과 같은 이유).
// 같은 분의 조각들은 읽을 때 합쳐진다(§ assembleSourceBars). 가드는 캔들 flush 와 같다 — 커밋 경합에서 진 쪽이 한 번 더 붙이지 않게.
const PACK_FLUSH_SQL = `INSERT INTO spot_candle_packs (pair, interval, bucket, bars)
       SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM spot_bot_state WHERE id = ? AND last_run = ? AND ref_price = ? AND book_version = ? AND COALESCE(length(tape_json), 0) = ?)
       ON CONFLICT(pair, interval, bucket) DO UPDATE SET bars = spot_candle_packs.bars || ',' || excluded.bars`;

function packFlushStmt(env: Env, pair: string, bucket: number, bars: string, guard: BotCommitGuard): D1PreparedStatement {
  return env.DB.prepare(PACK_FLUSH_SQL).bind(pair, PACK_SRC, bucket, bars, pair, guard.lastRun, guard.ref, guard.version, guard.tapeLen);
}

/** 한 봉을 버킷 맵에 합친다 — `CANDLE_UPSERT_SQL` 과 **같은 규칙**이어야 한다(시가 = 가장 이른 시각의 값, 종가 = 가장 늦은 시각의 값,
 * 고저 = 극값, 거래량 = 합). 다르면 봉이 닫혀 자리를 옮기는 순간(진행 중 → 묶음 → 테이블) 시가·종가가 바뀌어 보인다. 진행 중인 봉은
 * 거의 항상 봇이 먼저 열었으므로(봇 틱은 버킷 맨 앞부터 돈다) 유저가 그 버킷에 시장가를 내도 시가는 그대로다. */
function mergeBotBar(map: Map<number, CandleRow>, b: LiveBar): void {
  const ot = b.ot ?? b.b;
  const ct = b.ct ?? b.b;
  const cur = map.get(b.b);
  if (!cur) {
    map.set(b.b, { bucket: b.b, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v, open_at: ot, close_at: ct, buy_volume: b.bv ?? null, sell_volume: b.sv ?? null });
    return;
  }
  if (ot < cur.open_at) {
    cur.open = b.o;
    cur.open_at = ot;
  }
  cur.high = Math.max(cur.high, b.h);
  cur.low = Math.min(cur.low, b.l);
  if (ct >= cur.close_at) {
    cur.close = b.c;
    cur.close_at = ct;
  }
  cur.volume += b.v;
  cur.buy_volume = addVol(cur.buy_volume, b.bv);
  cur.sell_volume = addVol(cur.sell_volume, b.sv);
}

/** 원본 인터벌(1m/1h/1d) 봉을 출처들에서 모아 시간순 한 줄로 만든다. 봉은 `[from, to)` 구간 것만.
 *  rows   = 분 단위 행(유저 체결 + 옛 봇 봉). 버킷당 한 행(PK).
 *  packs  = 묶음 테이블 행(§ 닫힌 1분봉 묶음) · pending = 대기 묶음 텍스트 · live = 진행 중 봉.
 * ⚠ 봇 봉은 **(버킷, 시가 시각)으로 한 번만** 센다 — 묶음 테이블 → 대기 묶음 → 진행 중 봉 순으로(= 더 확정된 쪽 먼저). 통합
 * 폴링은 대기 묶음·진행 중 봉을 "이 요청의 봇 틱이 쓴 값"으로 받고 테이블은 그 뒤에 읽으므로, 그 사이 다른 요청이 그 시간을
 * 테이블로 넘기면 같은 봉이 양쪽에 다 보인다(정각 무렵 몇 ms) — 안 걸러 내면 그 시간의 거래량이 통째로 두 배가 된다.
 * 서로 다른 체결 묶음이 같은 분에 들어온 경우(§ PACK_FLUSH_SQL)는 시가 시각이 달라 둘 다 합쳐진다. */
export function assembleSourceBars(
  rows: CandleRow[],
  packs: { bars: string }[],
  pending: string | null | undefined,
  live: LiveBar | undefined,
  from: number,
  to: number,
): CandleRow[] {
  const map = new Map<number, CandleRow>();
  for (const r of rows) if (r.bucket >= from && r.bucket < to) map.set(r.bucket, { ...r });
  const seen = new Set<string>();
  const add = (b: LiveBar) => {
    if (b.b < from || b.b >= to) return;
    const key = `${b.b}:${b.ot ?? b.b}`;
    if (seen.has(key)) return;
    seen.add(key);
    mergeBotBar(map, b);
  };
  for (const p of packs) for (const b of parsePack(p.bars)) add(b);
  for (const b of parsePack(pending)) add(b);
  if (live) add(live);
  return [...map.values()].sort((a, b) => a.bucket - b.bucket);
}

/** 단일 가격 체결용 단축(진입/청산 등 개별 체결 — OHLC 가 전부 같은 가격). */
function candleUpsertOne(env: Env, pair: string, price: number, size: number, side: 'buy' | 'sell', now: number): D1PreparedStatement[] {
  return candleUpsertStmts(env, pair, { open: price, high: price, low: price, close: price, volume: size, ...sideVol(side, size) }, now);
}

/** 최근 체결을 interval 버킷으로 묶어 OHLCV 를 만든다(1s 등 단기 인터벌 + 영속 캔들 폴백 전용).
 * ⚠ 봇·유저 체결 모두 상태 행의 링 버퍼(tape_json)에 있다(§ 봇 합성 체결 테이프) — 그래서 이 함수가 볼 수 있는
 * 과거 범위는 링 버퍼 길이(TAPE_MAX ≈ 70초)로 제한되는데, <60s 인터벌은 애초에 과거 페이지가 없고(loadSpotCandles)
 * 기본 표시가 ~38봉이라 실사용엔 영향이 없다. */
async function bucketTradesToCandles(env: Env, pair: string, bucketMs: number, limit: number) {
  const stateRow = await env.DB.prepare('SELECT tape_json FROM spot_bot_state WHERE id = ?').bind(pair).first<{ tape_json: string | null }>();
  return bucketTapeToCandles(stateRow?.tape_json, bucketMs, limit);
}
/** bucketTradesToCandles 의 계산 — 테이프(상태 행의 tape_json)를 이미 손에 쥐었으면(§ TickCtx.tapeJson) 이것만 부른다. */
function bucketTapeToCandles(tapeJson: string | null | undefined, bucketMs: number, limit: number) {
  // 유저 체결도 테이프에 있다(§ userTapeStmt) — 시각순으로 다시 세운다(유저 체결과 봇 커밋이 겹치면 순서가 살짝 뒤바뀔 수 있다).
  const trades = parseTape(tapeJson)
    .map((t) => ({ price: t.price, size: t.size, created_at: t.createdAt }))
    .sort((a, b) => a.created_at - b.created_at);
  if (trades.length === 0) return [];

  const buckets = new Map<number, { open: number; high: number; low: number; close: number; volume: number }>();
  for (const t of trades) {
    const b = Math.floor(t.created_at / bucketMs) * bucketMs;
    const bucket = buckets.get(b);
    if (!bucket) {
      buckets.set(b, { open: t.price, high: t.price, low: t.price, close: t.price, volume: t.size });
    } else {
      bucket.high = Math.max(bucket.high, t.price);
      bucket.low = Math.min(bucket.low, t.price);
      bucket.close = t.price;
      bucket.volume += t.size;
    }
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(-limit)
    .map(([t, c]) => ({ time: Math.floor(t / 1000), open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume }));
}

/** OX 캔들 로드. 1m 이상은 영속 테이블(spot_candles)에서 읽어 히스토리가 시간이 지나도 사라지지 않게
 * 한다. 1s(및 <60s)는 단기 조회라 최신 거래 버킷팅. 영속 테이블이 아직 빈 인터벌(신규 배포 직후,
 * 거래가 아직 안 쌓인 상태)은 거래 버킷팅으로 폴백해 차트가 비지 않게 한다. */
/** 요청 하나가 읽는 원본 봉 행의 상한(2026-10-01). 롤업 인터벌은 목표 봉 하나에 원본이 ratio 개 들어서(30m ← 1m 30개), 봉 1000개 요청
 * 하나가 3만 행을 읽었다 — **회원가입만 하면 누구나** 170번 요청으로 하루 D1 읽기 한도(500만)를 끝내 사이트 전체를 멈출 수 있었다(감사).
 * 상한을 넘는 만큼은 목표 봉 수를 줄여 돌려주고(30m 이면 페이지당 100봉), 과거 페이지는 `more` 로 "더 있음"을 알린다. */
const SRC_ROW_CAP = 3000;

/** 캔들 응답 한 봉. buyVolume/sellVolume = 테이커 방향별 거래량(§ CandleBar) — 영속 봉(1m 이상)만 싣고,
 * NULL 이면 컬럼이 생기기 전의 봉이라 방향 정보가 없다(클라 24시간 체결강도가 합산에서 뺀다). */
type SpotCandleOut = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  buyVolume?: number | null;
  sellVolume?: number | null;
};

/** 캔들 조회가 봇 상태 행에서 물려받는 것(§ TickCtx) — 진행 중 봉들과 대기 묶음(§ 닫힌 1분봉 묶음).
 * `live` 가 null 이면 "모른다"(봇 틱이 실패했거나 경합에서 졌다) → 조회가 상태 행을 직접 읽는다. */
export interface CandleCtx {
  live: LiveBars | null;
  pack: string | null;
}

export async function loadSpotCandles(
  env: Env,
  pair: string,
  intervalCode: string,
  limit: number,
  endTimeMs?: number,
  ctx?: CandleCtx | null,
) {
  return (await loadSpotCandlesPage(env, pair, intervalCode, limit, endTimeMs, ctx)).candles;
}

export async function loadSpotCandlesPage(
  env: Env,
  pair: string,
  intervalCode: string,
  limit: number,
  endTimeMs?: number,
  ctx?: CandleCtx | null,
): Promise<{ candles: SpotCandleOut[]; more: boolean }> {
  const page = await readSpotCandlesPage(env, pair, intervalCode, limit, endTimeMs, ctx);
  // 최신 페이지만 빈 봉을 채운다(§ fillEmptyBars) — 과거 페이지는 지금 시각과 무관하다.
  if (!endTimeMs) page.candles = fillEmptyBars(page.candles, intervalSecFromCode(intervalCode), limit, Date.now());
  return page;
}

/** 체결이 없던 버킷을 **직전 종가의 빈 봉**(시가=고가=저가=종가, 거래량 0)으로 채운다 — 지금 막 시작한 봉까지(2026-10-25).
 * 봉은 그 버킷의 첫 체결로만 생겨서, 한산한 시장에선 새 1분봉이 :00 이 아니라 첫 체결(몇 초 뒤)에야 나타났다(제보 "최소 05초는
 * 되어야 새 봉이 생긴다" — prod 1분봉의 첫 체결은 경계 뒤 0~13초). 거래소 차트(바이낸스 kline)처럼 봉은 시각이 되면 생기고 체결이
 * 없으면 평평하다. 첫 체결이 오면 그 버킷은 진짜 봉으로 바뀐다(시가 = 그 체결가). 메모리 계산이라 D1 읽기·쓰기는 그대로다.
 * ⚠ 사이의 빈 버킷도 채운다 — 끝만 채우면 다음 폴링이 받은 구간에서 빠진 빈 봉이 차트에서 사라졌다 나타났다 한다(1초봉).
 * ⚠ 결과는 버킷 하나에 봉 하나인 연속열의 마지막 `limit` 개 — 봇이 오래 멈춰 진행 중 봉이 몇 시간 전 것이어도 그만큼만 만든다.
 * ⚠ 빈 봉의 방향별 거래량은 null 이 아니라 0 이다(null 은 "방향 정보 없음" — § SpotCandleOut). */
function fillEmptyBars(candles: SpotCandleOut[], sec: number, limit: number, nowMs: number): SpotCandleOut[] {
  if (candles.length === 0 || limit <= 0) return candles;
  // 버킷 격자에서 벗어난 봉이 있으면 손대지 않는다(아래 격자 순회가 그 봉을 건너뛰어 잃게 된다 — 현재는 없다).
  if (candles.some((c) => c.time % sec !== 0)) return candles;
  const end = Math.max(Math.floor(nowMs / 1000 / sec) * sec, candles[candles.length - 1].time);
  const start = Math.max(candles[0].time, end - (limit - 1) * sec);
  const out: SpotCandleOut[] = [];
  let i = 0;
  let close = candles[0].close;
  for (let t = start; t <= end; t += sec) {
    while (i < candles.length && candles[i].time < t) close = candles[i++].close; // start 앞의 봉은 종가만 물려받는다
    if (i < candles.length && candles[i].time === t) {
      close = candles[i].close;
      out.push(candles[i++]);
    } else {
      out.push({ time: t, open: close, high: close, low: close, close, volume: 0, buyVolume: 0, sellVolume: 0 });
    }
  }
  return out;
}

/** 심볼 선택기용 — **거래 중인 전 가상 코인**의 현재가(마지막 체결가)와 24시간 변동(2026-11-20).
 * 예전엔 선택기가 코인마다 `?candles=1&interval=1h&limit=24` 를 따로 불러서, 열어 둔 동안 **5초마다 코인 수만큼** 요청이 나갔다(10종이면
 * 초당 2요청 — 무료 요청 한도 10만/일을 코인 수에 비례해 먹는다). 지금은 한 요청 = D1 batch 한 번이고 코인마다 행 3개만 읽는다(상태 행 1 +
 * 24시간 창의 가장 오래된·가장 새 1시간봉 1개씩 — 예전엔 코인마다 ~24행). 값은 예전 식과 같다: 가격 = 가장 늦게 찍힌 종가(봇의 진행 중
 * 봉 ↔ 유저 체결이 쓴 이번 시간 행 중 늦은 쪽), 기준 = 24시간 창에서 가장 이른 시가. 봇은 굴리지 않는다(조회일 뿐). */
export async function loadVirtualStats(env: Env): Promise<Record<string, { price: number; changePct: number }>> {
  await ensureCoins(env);
  const now = Date.now();
  const pairs = coinRows().filter((c) => isOpenCoin(c, now)).map((c) => c.id);
  if (pairs.length === 0) return {};
  const HOUR = 3_600_000;
  const from = (Math.floor(Date.now() / HOUR) - 23) * HOUR; // 지금 시간 포함 24개 1시간봉 창
  type Edge = { bucket: number; open: number; close: number; open_at: number; close_at: number };
  const edge = (p: string, dir: 'ASC' | 'DESC') =>
    env.DB.prepare(
      `SELECT bucket, open, close, open_at, close_at FROM spot_candles WHERE pair = ? AND interval = '1h' AND bucket >= ? ORDER BY bucket ${dir} LIMIT 1`,
    ).bind(p, from);
  const res = await env.DB.batch([
    env.DB.prepare(`SELECT id, ref_price, live_json FROM spot_bot_state WHERE id IN (${pairs.map(() => '?').join(',')})`).bind(...pairs),
    ...pairs.flatMap((p) => [edge(p, 'ASC'), edge(p, 'DESC')]),
  ]);
  const rows = new Map((res[0].results as { id: string; ref_price: number; live_json: string | null }[]).map((r) => [r.id, r]));
  const out: Record<string, { price: number; changePct: number }> = {};
  pairs.forEach((p, i) => {
    const st = rows.get(p);
    const first = res[1 + i * 2].results[0] as Edge | undefined;
    const last = res[2 + i * 2].results[0] as Edge | undefined;
    const live = parseLive(st?.live_json)['1h'];
    const liveIn = live && live.b >= from ? live : undefined;
    // 가장 이른 시가 — 더 이른 버킷, 같은 버킷이면 더 일찍 찍힌 쪽(§ CANDLE_UPSERT_SQL 과 같은 규칙)
    let open: number | undefined;
    let openBucket = Infinity;
    let openAt = Infinity;
    const offerOpen = (bucket: number, at: number, v: number) => {
      if (bucket < openBucket || (bucket === openBucket && at < openAt)) {
        openBucket = bucket;
        openAt = at;
        open = v;
      }
    };
    if (first) offerOpen(first.bucket, first.open_at || first.bucket, first.open);
    if (liveIn) offerOpen(liveIn.b, liveIn.ot ?? liveIn.b, liveIn.o);
    // 가장 늦은 종가
    let price: number | undefined;
    let closeAt = -Infinity;
    if (last && (last.close_at || last.bucket) > closeAt) {
      closeAt = last.close_at || last.bucket;
      price = last.close;
    }
    if (liveIn && (liveIn.ct ?? liveIn.b) >= closeAt) price = liveIn.c;
    price ??= st?.ref_price;
    if (price == null || !(price > 0)) return;
    const ref = open ?? price;
    out[p] = { price, changePct: ref > 0 ? ((price - ref) / ref) * 100 : 0 };
  });
  return out;
}

const CANDLE_COLS = 'bucket, open, high, low, close, volume, open_at, close_at, buy_volume, sell_volume';

/** 캔들 조회 한 번의 기하 — 목표 인터벌을 어느 저장 인터벌에서 몇 배로 굴리나, 원본을 몇 행 읽나(§ PERSIST_INTERVALS, § SRC_ROW_CAP).
 * ⚠ <60s(1초봉 등)엔 쓰지 않는다 — 영속 테이블이 없고 테이프에서 만든다(§ bucketTradesToCandles). */
interface CandleGeo {
  sec: number;
  bucketMs: number;
  srcCode: string;
  ratio: number;
  /** 원본 행 상한으로 줄인 목표 봉 수 */
  limit: number;
  srcLimit: number;
  /** 원본이 1분봉이라 묶음(§ 닫힌 1분봉 묶음)도 읽는다 */
  packed: boolean;
  packLimit: number;
}
type PackRow = { bucket: number; bars: string };

function candleGeo(sec: number, limit: number): CandleGeo {
  // 저장하지 않는 인터벌은 **정수배가 되는 가장 큰 저장 인터벌**에서 굴려 만든다(§ PERSIST_INTERVALS).
  // 예: 15m ← 1m 15개, 4h ← 1h 4개, 1w ← 1d 7개. 그만큼 원본 봉을 더 읽어야 하므로 limit 에 배수를 건다.
  const src = [...PERSIST_INTERVALS].reverse().find(([, s]) => sec % s === 0) ?? PERSIST_INTERVALS[0];
  const [srcCode, srcSec] = src;
  const ratio = Math.max(1, Math.round(sec / srcSec));
  // 원본 행 상한(§ SRC_ROW_CAP) 안에 들어가게 목표 봉 수를 줄인다.
  limit = Math.max(1, Math.min(limit, Math.floor(SRC_ROW_CAP / ratio)));
  const srcLimit = limit * ratio;
  // 1분봉이 원본이면 묶음도 읽는다 — 묶음 한 행 = 한 시간치라 봉 srcLimit 개에 행 srcLimit/60 개면 된다(+여유 2).
  return { sec, bucketMs: sec * 1000, srcCode, ratio, limit, srcLimit, packed: srcCode === PACK_SRC, packLimit: Math.ceil(srcLimit / PACK_BARS) + 2 };
}

/** 최신 페이지는 **요청한 목표 봉들이 걸친 구간만** 읽는다(2026-10-01) — LIMIT 만 걸면 진행 중인 봉이 막 시작했어도 원본
 * ratio×봉 수를 다 읽었다(30m 차트를 띄워 두면 1초마다 90행 = 한 사람이 14시간이면 하루 읽기 한도). 구간 하한을 두면 진행 중 봉은
 * 지금까지 닫힌 원본만큼만 읽는다(평균 절반 이하, 클라는 평소 1봉만 요청한다 — useTradingStore spotTick). */
function latestWindowStart(g: CandleGeo, nowMs: number): number {
  return (Math.floor(nowMs / g.bucketMs) - (g.limit - 1)) * g.bucketMs;
}
/** 최신 페이지의 **테이블** 읽기 — 분 단위 행(+ 1분봉이면 묶음). 진행 중 봉·대기 묶음은 테이블이 아니라 봇 상태 행에 있다. */
function latestTableStmts(env: Env, pair: string, g: CandleGeo, windowStart: number): D1PreparedStatement[] {
  const stmts = [
    env.DB.prepare(`SELECT ${CANDLE_COLS} FROM spot_candles WHERE pair = ? AND interval = ? AND bucket >= ? ORDER BY bucket DESC LIMIT ?`).bind(
      pair,
      g.srcCode,
      windowStart,
      g.srcLimit,
    ),
  ];
  if (g.packed) {
    stmts.push(
      env.DB.prepare('SELECT bucket, bars FROM spot_candle_packs WHERE pair = ? AND interval = ? AND bucket >= ? ORDER BY bucket DESC LIMIT ?').bind(
        pair,
        g.srcCode,
        packBucketOf(windowStart),
        g.packLimit,
      ),
    );
  }
  return stmts;
}
/** latestTableStmts 의 결과(같은 순서) + 상태 행의 진행 중 봉·대기 묶음 → 원본 봉(시간 오름차순). ⚠ 둘은 **같은 시점**이어야 한다
 * (같은 batch, 또는 그 사이 테이블에 아무도 안 썼다 — § MarketTick.tablesFresh). 다르면 넘어가는 중인 봉을 두 번 세거나 놓친다. */
function assembleLatest(g: CandleGeo, res: D1Result[], live: LiveBars, pack: string | null | undefined, windowStart: number): CandleRow[] {
  const rows = res[0].results as CandleRow[];
  const packs = g.packed ? (res[1].results as PackRow[]) : [];
  return assembleSourceBars(rows, packs, g.packed ? pack : null, live[g.srcCode], windowStart, Infinity);
}

/**
 * 통합 폴링(§ state.ts `?tick=`)용 최신 캔들(2026-12-09) — 테이블 읽기 문장을 **먼저 내주고**(봇 상태 행과 같은 batch 로 읽힌다,
 * § runMarketMakerWith) 그 결과와 그 요청의 봇 스냅샷(진행 중 봉·대기 묶음·테이프)으로 봉을 만든다. 결과는
 * `loadSpotCandles(…, limit)` 과 같다. 미리 읽은 걸 못 믿으면(`fresh` false — 봇 커밋이 테이블을 건드렸거나 sweep 이 유저 체결을 냈다,
 * 스냅샷이 없다, batch 가 깨졌다) 예전처럼 직접 읽는다.
 */
export function latestCandlePlan(env: Env, pair: string, intervalCode: string, limit: number) {
  const sec = intervalSecFromCode(intervalCode);
  const fallback = (ctx: TickCtx | undefined) => loadSpotCandles(env, pair, intervalCode, limit, undefined, ctx);
  if (sec < 60) {
    // 1초봉 등 — 테이블이 없다. 테이프 전체를 손에 쥐었으면(§ TickCtx.tapeJson) 읽을 게 없다.
    return {
      stmts: [] as D1PreparedStatement[],
      finish: async (_res: D1Result[] | null, ctx: TickCtx | undefined, _fresh: boolean): Promise<SpotCandleOut[]> =>
        ctx?.tapeJson != null ? fillEmptyBars(bucketTapeToCandles(ctx.tapeJson, sec * 1000, limit), sec, limit, Date.now()) : fallback(ctx),
    };
  }
  const g = candleGeo(sec, limit);
  const windowStart = latestWindowStart(g, Date.now());
  return {
    stmts: latestTableStmts(env, pair, g, windowStart),
    finish: async (res: D1Result[] | null, ctx: TickCtx | undefined, fresh: boolean): Promise<SpotCandleOut[]> => {
      if (!res || !fresh || !ctx?.live) return fallback(ctx);
      const page = await finishCandlePage(env, pair, g, assembleLatest(g, res, ctx.live, ctx.pack, windowStart), true, -Infinity, undefined, ctx.tapeJson);
      return fillEmptyBars(page.candles, sec, limit, Date.now()); // § loadSpotCandlesPage — 최신 페이지만
    },
  };
}

async function readSpotCandlesPage(
  env: Env,
  pair: string,
  intervalCode: string,
  limit: number,
  endTimeMs: number | undefined,
  ctx: CandleCtx | null | undefined,
): Promise<{ candles: SpotCandleOut[]; more: boolean }> {
  const sec = intervalSecFromCode(intervalCode);
  // ⚠ 1s 등 <60s 는 영속 테이블이 없어(최신 거래 버킷팅) 과거 페이지가 존재하지 않는다 —
  // endTime 이 오면 빈 배열을 돌려줘서 클라가 "더 없음"으로 확정하게 한다(무한 재시도 방지).
  if (sec < 60) return { candles: endTimeMs ? [] : await bucketTradesToCandles(env, pair, sec * 1000, limit), more: false };

  const g = candleGeo(sec, limit);
  const { srcCode, srcLimit, packed, packLimit } = g;
  type StateRow = { live_json?: string | null; pack_json: string | null };

  let asc: CandleRow[];
  let more: boolean;
  let cover = -Infinity; // 과거 페이지: 이 시각부터는 원본 봉이 빠짐없이 모였다(그 앞은 읽기 상한에 잘렸을 수 있다)
  if (!endTimeMs) {
    // ── 최신 페이지 ── 요청한 목표 봉들이 걸친 구간만(§ latestWindowStart).
    const windowStart = latestWindowStart(g, Date.now());
    // ⚠ 진행 중 봉·대기 묶음은 테이블이 아니라 봇 상태 행에 있다. 통합 폴링(`?tick=`)에선 봇 틱이 방금 읽고 쓴 값을 그대로 받고
    // (§ TickCtx — 같은 요청에서 같은 행을 두 번 읽지 않는다), 아니면 여기서 **같은 batch 로** 읽는다(한 트랜잭션이라 "넘기는 중간"을
    // 보지 않는다 — 예전엔 두 조회가 따로라 그 사이 봉이 테이블로 넘어가면 그 봉을 두 번 셌다).
    const stmts = latestTableStmts(env, pair, g, windowStart);
    const known = ctx?.live ? ctx : null;
    if (!known) stmts.push(env.DB.prepare('SELECT live_json, pack_json FROM spot_bot_state WHERE id = ?').bind(pair));
    const res = await env.DB.batch(stmts);
    const stateRow = known ? null : ((res[res.length - 1].results[0] as StateRow | undefined) ?? null);
    asc = assembleLatest(g, res, known ? known.live! : parseLive(stateRow?.live_json), known ? known.pack : stateRow?.pack_json, windowStart);
    more = true;
  } else {
    // ── 과거 페이지 ── endTimeMs "이전" 봉만(차트에서 왼쪽으로 스크롤할 때 이어 받는다). 진행 중 봉은 관계없다.
    // 묶음을 먼저 읽고, 묶음이 상한까지 찼으면 분 단위 행은 **그 묶음들이 덮는 구간만** 읽는다 — 묶음 이후의 분 단위 행은
    // 유저 체결뿐이라 드문드문한데, 하한 없이 srcLimit 행을 채우려 들면 몇 주 전까지 거슬러 읽는다(쓰지도 않을 행).
    let packs: PackRow[] = [];
    let pending: string | null = null;
    let lower = -Infinity;
    // 1분봉 원본은 보관 기간(§ RETAIN_1M_MS) 안만 — 그 앞은 지웠거나(묶음 이후) 숨긴다(옛 행). 하한에 닿으면 "더 없음".
    const floor = packed ? retainFloor(Date.now()) : -Infinity;
    if (endTimeMs <= floor) return { candles: [], more: false };
    if (packed) {
      const res = await env.DB.batch([
        env.DB.prepare(
          'SELECT bucket, bars FROM spot_candle_packs WHERE pair = ? AND interval = ? AND bucket < ? AND bucket >= ? ORDER BY bucket DESC LIMIT ?',
        ).bind(pair, srcCode, endTimeMs, floor, packLimit),
        // 대기 묶음에 endTimeMs 이전 봉이 있을 수 있다(막 만든 코인처럼 차트가 가진 봉이 한 시간도 안 될 때)
        env.DB.prepare('SELECT pack_json FROM spot_bot_state WHERE id = ?').bind(pair),
      ]);
      packs = res[0].results as PackRow[];
      pending = (res[1].results[0] as StateRow | undefined)?.pack_json ?? null;
      if (packs.length >= packLimit) lower = packs[packs.length - 1].bucket;
    }
    const rows = (
      await env.DB.prepare(
        `SELECT ${CANDLE_COLS} FROM spot_candles WHERE pair = ? AND interval = ? AND bucket < ? AND bucket >= ? ORDER BY bucket DESC LIMIT ?`,
      )
        .bind(pair, srcCode, endTimeMs, Math.max(0, lower, floor), srcLimit)
        .all<CandleRow>()
    ).results;
    // 어느 쪽이든 읽기 상한에 닿았으면 그 출처의 가장 오래된 봉 앞은 못 본 것이다 → 둘 다 다 본 구간(cover)만 쓴다.
    if (rows.length >= srcLimit) cover = rows[rows.length - 1].bucket;
    cover = Math.max(cover, lower);
    asc = assembleSourceBars(rows, packs, pending, undefined, Math.max(cover, floor), endTimeMs);
    more = Number.isFinite(cover); // 하한(floor)까지 다 읽었으면 -Infinity 그대로 → 더 없음
  }
  return finishCandlePage(env, pair, g, asc, more, cover, endTimeMs);
}

/** 원본 봉(시간 오름차순) → 응답 봉(목표 인터벌로 롤업). 최신 페이지는 `more`=true·`cover`=-Infinity·`endTimeMs` 없음.
 * `tapeJson` = 상태 행의 테이프를 이미 쥐고 있으면(§ TickCtx) — 원본이 하나도 없을 때의 폴백이 다시 읽지 않게. */
async function finishCandlePage(
  env: Env,
  pair: string,
  g: CandleGeo,
  asc: CandleRow[],
  more: boolean,
  cover: number,
  endTimeMs: number | undefined,
  tapeJson?: string | null,
): Promise<{ candles: SpotCandleOut[]; more: boolean }> {
  const { srcLimit, ratio, bucketMs, limit } = g;
  if (asc.length > srcLimit) {
    asc = asc.slice(-srcLimit);
    if (endTimeMs) {
      more = true;
      cover = Math.max(cover, asc[0].bucket);
    }
  }
  // 과거 페이지 요청인데 결과가 없으면 진짜로 더 없는 것 — 거래 버킷팅 폴백으로 최신 구간을
  // 돌려주면 클라가 "받았다"고 착각해 같은 구간을 무한히 다시 붙인다.
  if (asc.length === 0) {
    if (endTimeMs) return { candles: [], more: false };
    return { candles: tapeJson != null ? bucketTapeToCandles(tapeJson, bucketMs, limit) : await bucketTradesToCandles(env, pair, bucketMs, limit), more: false };
  }
  if (ratio === 1) {
    return {
      candles: asc.map((r) => ({
        time: Math.floor(r.bucket / 1000),
        open: r.open,
        high: r.high,
        low: r.low,
        close: r.close,
        volume: r.volume,
        buyVolume: r.buy_volume,
        sellVolume: r.sell_volume,
      })),
      more,
    };
  }
  // 롤업 — 원본 봉을 목표 버킷으로 묶는다(open=첫 봉, close=마지막 봉, high/low=극값, volume=합).
  // 원본이 시간순(asc)이라 open/close 가 자연히 맞는다.
  const merged = new Map<number, { open: number; high: number; low: number; close: number; volume: number; buy: number | null; sell: number | null }>();
  for (const r of asc) {
    const b = Math.floor(r.bucket / bucketMs) * bucketMs;
    const cur = merged.get(b);
    if (!cur) {
      merged.set(b, { open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume, buy: r.buy_volume, sell: r.sell_volume });
    } else {
      cur.high = Math.max(cur.high, r.high);
      cur.low = Math.min(cur.low, r.low);
      cur.close = r.close;
      cur.volume += r.volume;
      cur.buy = addVol(cur.buy, r.buy_volume);
      cur.sell = addVol(cur.sell, r.sell_volume);
    }
  }
  const targets = [...merged.entries()].sort((a, b) => a[0] - b[0]);
  // 과거 페이지에서 원본이 잘린 지점(cover)에 걸친 맨 앞 목표 봉은 반쪽이다 → 뺀다(다음 페이지가 그 봉을 통째로 다시 받는다).
  // 하나뿐이면 두고 보낸다 — 빈 응답은 클라가 "끝"으로 읽는다.
  if (endTimeMs && targets.length > 1 && targets[0][0] < cover) targets.shift();
  return {
    candles: targets.slice(-limit).map(([t, c]) => ({
      time: Math.floor(t / 1000),
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
      buyVolume: c.buy,
      sellVolume: c.sell,
    })),
    more,
  };
}

// ── 봇 호가 사다리 = spot_bot_state 의 JSON 한 칸(예전엔 spot_orders 44행) ──────────────────
// ⚠⚠ 왜 테이블이 아니라 한 칸인가: 사다리는 매 틱 통째로 새로 깔리는 **스냅샷**이지 이력이 아니다.
// 그런데 44개를 44행으로 쓰면 (a)틱마다 INSERT 44문장 + DELETE 1문장이 나가 **cron 1회가 D1 쿼리
// 한도(invocation당 1,000)의 950 을 먹어** 가상코인을 하나도 더 못 늘리고 (b)하루 172만 행을 쓰고
// 지우느라 월 rows written 포함분(5,000만)을 넘긴다. 사다리를 이 JSON 한 칸에 담으면 **봇이 이미
// 갱신하고 있던 상태 UPDATE 에 컬럼 하나가 붙을 뿐**이라 문장이 0 개 늘고(틱당 70→~25), 매칭 쪽도
// "스냅샷 읽어 메모리에서 walking" 이라는 기존 패턴을 그대로 쓴다.
// 형식: {"o":액터봇id,"b":[[가격,수량],...],"a":[...]} — b=매수(가격 내림차순), a=매도(오름차순).
export interface BookLevel {
  price: number;
  size: number;
}
export interface BotBook {
  owner: string; // 이 사다리를 깐 봇(체결 시 재고/현금/수수료 정산 대상)
  bids: BookLevel[];
  asks: BookLevel[];
}

function emptyBook(): BotBook {
  return { owner: BOT_USER_IDS[0], bids: [], asks: [] };
}

/** 저장된 JSON → 사다리. 컬럼이 비었거나(마이그레이션 직후) 깨졌으면 빈 호가창으로 떨어진다 —
 * 빈 호가창이어도 시장가는 합성 흡수로 체결되고 지정가는 대기하므로, 다음 재호가(<1초)면 복구된다. */
export function parseBook(json: string | null | undefined): BotBook {
  if (!json) return emptyBook();
  try {
    const o = JSON.parse(json) as { o?: string; b?: [number, number][]; a?: [number, number][] };
    return {
      owner: o.o || BOT_USER_IDS[0],
      bids: (o.b ?? []).map(([price, size]) => ({ price, size })),
      asks: (o.a ?? []).map(([price, size]) => ({ price, size })),
    };
  } catch {
    return emptyBook();
  }
}

/** 사다리 → JSON. 다 소비된 레벨(수량 0)은 빼서 호가창에 유령 가격대가 남지 않게 한다. */
function serializeBook(b: BotBook): string {
  return JSON.stringify({
    o: b.owner,
    b: b.bids.filter((l) => l.size > EPS).map((l) => [l.price, l.size]),
    a: b.asks.filter((l) => l.size > EPS).map((l) => [l.price, l.size]),
  });
}

/** 테이커가 소비할 반대편 레벨들을 가격 우선순위 순으로. limitPrice 가 있으면 그보다 불리한 레벨은 제외
 * (매도호가를 살 땐 price<=limit, 매수호가에 팔 땐 price>=limit — 최우선호가보다 유리하게는 안 체결).
 * ⚠ 반환 배열의 원소는 `book` 안의 객체를 **그대로 참조**한다 — walking 하며 `level.size -= take` 로
 * 깎으면 그 결과가 serializeBook 에 그대로 반영된다(별도 인덱스 추적 불필요). */
function makerLevels(book: BotBook, makerSide: 'buy' | 'sell', limitPrice: number | null): BookLevel[] {
  const levels = makerSide === 'sell' ? book.asks : book.bids;
  const sorted = [...levels].sort((x, y) => (makerSide === 'sell' ? x.price - y.price : y.price - x.price));
  if (limitPrice == null) return sorted;
  return sorted.filter((l) => (makerSide === 'sell' ? l.price <= limitPrice : l.price >= limitPrice));
}

// 체결 경로가 읽는 사다리 — 상장·상폐 칸도 같이 읽어 **그 행으로** 열려 있는지 정한다(§ _coins.ts isOpenCoin)
const BOOK_COLS = 'book_json, book_version, list_at, delist_at, settle_price';
const PRICE_COLS = 'ref_price, fair, anchor'; // 유저 체결이 옮기는 가격 칸(§ PriceRow)
interface BookRow extends Pick<CoinRow, 'list_at' | 'delist_at' | 'settle_price'> {
  book_json: string | null;
  book_version: number;
}

/** 소비한 사다리를 되쓴다. ⚠ `book_version` 가드 — 그 사이 재호가가 새 사다리를 깔았으면 0행이 되어
 * **옛 사다리로 덮어쓰는 사고를 막는다**. 0행이어도 체결 자체는 그대로 성립한다(봇은 무한 유동성 풀이라
 * "물량이 모자라 못 판다"가 없다) — 예전 spot_orders 시절의 best-effort 소비와 같은 관용구다. */
function bookWriteStmt(env: Env, pair: string, book: BotBook, version: number): D1PreparedStatement {
  return env.DB.prepare('UPDATE spot_bot_state SET book_json=?, book_version=book_version+1 WHERE id=? AND book_version=?')
    .bind(serializeBook(book), pair, version);
}

// ── 봇 합성 체결 테이프 = spot_bot_state.tape_json 한 칸(2026-08-01, § D1 예산) ──────────
// ⚠⚠ **D1 청구서의 유일한 항목은 "rows written" 이고, 그 79% 가 이 테이프였다.** 실측
// (`npx wrangler d1 insights ox64 --sort-by writes --timePeriod 1d`, 2026-08-01): 하루 96만 행 중
// `spot_trades` INSERT 51만 + 보존기간 DELETE 25만 = **76만 행**. 원인은 튜닝이 아니라 구조다 — 봇은
// 분당 24틱 이상을 영구히 돌고 한 틱이 3~6건을 찍으므로 **초당 ~4.5행이 영원히 INSERT** 되고, 6시간 뒤
// 같은 수만큼 DELETE 된다. D1 은 한 문장을 "바뀐 행 1 + 갱신된 인덱스 항목 수"로 세므로(암묵 PK 인덱스 포함 — 실측: spot_trades 3, 인덱스
// 2개인 fee_ledger 4) 체결 한 건의 생애비용이 ~4.5 rows written 이다.
//
// 그런데 이 테이프를 실제로 읽는 곳은 (a)호가창 "체결" 탭 최근 30건 (b)1s 등 <60s 캔들 버킷팅뿐이고,
// 차트 히스토리는 `spot_candles` 가 따로 영구 보관한다 → 이건 **이력 테이블이 아니라 최근 N건짜리 링
// 버퍼**다. 행으로 쪼갤 이유가 없으므로 `book_json` 과 똑같이 상태 행의 JSON 한 칸에 담는다: 봇이 어차피
// 매 틱 UPDATE 하던 행이라 **테이프의 쓰기 비용이 통째로 0** 이 된다(rows written 은 행 수만 세고 바이트는
// 세지 않으므로, 10KB JSON 을 매 틱 덮어써도 1행이다). 보존기간 DELETE 도 함께 사라진다(링 버퍼는 넘치는
// 쪽이 자동으로 잘려나가므로 "누가 이 행을 지우는가" 문제 자체가 없다 — § 봇이 만드는 행은 쌓이면 안 된다).
//
// ⚠⚠ **유저 체결도 이 테이프에 얹는다(2026-10-17)** — 예전엔 유저 체결만 `spot_trades` 행으로 남겼는데, 큰 시장가 한 방이
// 프린트 20줄 × (INSERT 3행 + 6시간 뒤 보존기간 DELETE 3행) = **120행**이라 지난 한 달 쓰기의 ~40% 가 이것이었다
// (insights: INSERT 23만 + DELETE 14만 행). 체결 원장은 따로 있다(orders·fee_ledger) — 이 칸은 화면용 링 버퍼다.
// 유저 체결은 다섯 번째 칸 1 로 표시하고(`[가격,수량,방향,시각,1]`), 같은 batch 의 UPDATE 한 문장으로 이어 붙인다
// (§ userTapeStmt — 행 1개). 봇 커밋이 유저 체결 전에 읽은 테이프로 덮어쓰지 못하게 커밋 가드에 테이프 길이를 넣었다
// (§ BotCommitGuard.tapeLen). 새 체결 경로를 추가할 때: 봇이든 유저든 이 테이프에.
export interface TapeTrade {
  price: number;
  size: number;
  takerSide: 'buy' | 'sell' | null;
  createdAt: number;
  user?: boolean; // 유저 체결(JSON 다섯 번째 칸 1) — 체결 목록에서 봇 체결에 밀려 잘리지 않게(§ mergeRecentTrades)
}

// 링 버퍼 길이 — 1s 캔들이 이 테이프를 버킷팅해 만들어지므로 "몇 초치까지 그릴 수 있나"를 정한다.
// 봇이 초당 ~10건을 찍으므로 700건 ≈ 70초 ≈ 1s 봉 70개(차트 기본 표시가 ~38봉이라 넉넉하다. <60s 는
// 애초에 과거 페이지가 없어 스크롤로 더 받아올 수도 없다 — loadSpotCandles 참고).
// ⚠ 늘려도 rows written 은 그대로 1행이지만(비용 무관) 매 틱 직렬화/파싱하는 바이트가 커진다.
const TAPE_MAX = 700;

/** JSON → 테이프. 컬럼이 비었거나(마이그레이션 직후) 깨졌으면 빈 배열 — 봇이 다음 틱부터 다시 채운다. */
export function parseTape(json: string | null | undefined): TapeTrade[] {
  if (!json) return [];
  try {
    const arr = JSON.parse(json) as [number, number, number, number, number?][];
    if (!Array.isArray(arr)) return [];
    return arr.map(([price, size, taker, createdAt, user]) => {
      const t: TapeTrade = { price, size, takerSide: taker === 1 ? 'buy' : taker === 0 ? 'sell' : null, createdAt };
      if (user === 1) t.user = true;
      return t;
    });
  } catch {
    return [];
  }
}

/** 테이프 → JSON(최근 TAPE_MAX 건만). 배열의 배열로 담아 키 이름이 매 건 반복되지 않게 한다. */
export function serializeTape(trades: TapeTrade[]): string {
  return JSON.stringify(
    trades.slice(-TAPE_MAX).map((t) => {
      const row = [t.price, t.size, t.takerSide === 'buy' ? 1 : t.takerSide === 'sell' ? 0 : -1, t.createdAt];
      if (t.user) row.push(1);
      return row;
    }),
  );
}

/** 호가창 "체결" 목록에 싣는 최근 건수(클라 표시 상한과 같은 값 — CLAUDE.md §6 호가창·체결 표시 개수 ②). */
const TRADES_SHOWN = 50;

// ── 테이프는 문자열 그대로 다룬다(2026-10-01, cron CPU 초과 수정) ─────────────────────────────
// ⚠⚠ 예전엔 커밋마다 **700건 전체를 객체로 풀었다가(parseTape) 다시 문자열로(serializeTape)** 만들었다 — 새로
// 붙는 건 몇 건뿐인데. 그게 cron 1회 CPU 의 ~1/4 이었고(무료 플랜 10ms, § LadderDebt 와 함께 cron 이 통째로
// 죽던 원인), 폴링도 매번 700건을 풀어 그중 50건만 썼다. 형식이 `[[가격,수량,방향,시각],…]` 라 항목 경계는 항상
// `],[` 다(값이 전부 숫자라 괄호·쉼표가 끼지 않는다 — serializeTape 만 이 칸을 쓴다). 그래서 뒤에서부터 경계를
// 세어 필요한 꼬리만 자르거나 푼다. ⚠ 이 칸에 다른 형식(공백·객체)을 쓰는 코드를 넣지 말 것.
/** 테이프 JSON 에서 "마지막 n 건"이 시작하는 위치(그 첫 항목의 `[`). 항목이 n 건 이하면 1(맨 앞 항목). */
function tapeTailStart(json: string, n: number): number {
  let from = json.length;
  for (let k = 0; k < n; k++) {
    const b = json.lastIndexOf('],[', from - 1);
    if (b < 0) return 1;
    from = b;
  }
  return from + 2;
}
const isTapeJson = (json: string | null | undefined): json is string =>
  !!json && json.length >= 4 && json.startsWith('[[') && json.endsWith(']]');

/** 테이프의 **마지막 n 건만** 객체로 푼다(체결 목록·틱 시각 출발점용 — 700건을 다 풀 이유가 없다). */
export function tapeTail(json: string | null | undefined, n: number): TapeTrade[] {
  if (!json || n <= 0) return [];
  if (!isTapeJson(json)) return parseTape(json).slice(-n); // "[]" 또는 예상 밖 형식 — 통째로 풀어 본다
  return parseTape(`[${json.slice(tapeTailStart(json, n), -1)}]`);
}

/** 유저 체결 항목만 골라내는 패턴 — 항목은 숫자뿐이라 `,1]` 로 **끝나는** 건 다섯 번째 칸(유저 표시)뿐이다
 * (세 번째 칸 방향 1 뒤엔 항상 시각이 온다). */
const USER_TAPE_ITEM = /\[[^[\]]*,1\]/g;
/** 체결 목록에 싣는 유저 체결 상한(예전 `spot_trades` 조회의 LIMIT 30 과 같은 값). */
const USER_TAPE_SHOWN = 30;

/** 체결 목록용 테이프 = 꼬리 TRADES_SHOWN 건 + **그보다 앞에 묻힌 최근 유저 체결**(TRADE_VIEW_WINDOW_MS 안, 최대
 * USER_TAPE_SHOWN 건). 봇 flurry 가 유저 시장가 20줄 뒤에 40건을 찍으면 꼬리 50건에 유저 줄이 다 안 들어온다 —
 * 자기 체결이 목록에서 잘리지 않게 문자열에서 유저 항목만 따로 건진다(700건을 다 풀지 않는다, § tapeTail). */
export function displayTape(json: string | null | undefined): TapeTrade[] {
  const tail = tapeTail(json, TRADES_SHOWN);
  const found = json ? json.match(USER_TAPE_ITEM) : null;
  if (!found) return tail;
  const since = Date.now() - TRADE_VIEW_WINDOW_MS;
  const firstTail = tail[0]?.createdAt ?? Infinity;
  const older = parseTape(`[${found.slice(-USER_TAPE_SHOWN).join(',')}]`).filter((t) => t.createdAt > since && t.createdAt < firstTail);
  return older.length ? [...older, ...tail] : tail;
}

/** 새 체결을 테이프 JSON 끝에 이어 붙이고 앞쪽(오래된 쪽)을 잘라 최근 TAPE_MAX 건을 남긴다 — **기존 항목은
 * 풀지 않는다**. 형식이 깨진 값이면 버리고 새 체결로만 시작한다(parseTape 가 깨진 값을 빈 테이프로 보는 것과 같다). */
export function appendTape(json: string | null | undefined, fresh: TapeTrade[]): string {
  const keep = TAPE_MAX - Math.min(fresh.length, TAPE_MAX);
  const kept = isTapeJson(json) && keep > 0 ? json.slice(tapeTailStart(json, keep), -1) : '';
  const add = fresh.length ? serializeTape(fresh).slice(1, -1) : ''; // serializeTape 가 이미 TAPE_MAX 건으로 자른다
  return `[${kept}${kept && add ? ',' : ''}${add}]`;
}

// ── 유저 체결은 "한 줄"이 아니라 walking 한 만큼 여러 줄로 찍는다(2026-09-03) ─────────────
// ⚠ 예전엔 시장가 한 방을 **1건으로 집계**해 찍었다(체결 테이프에 "3,000,000개" 한 줄, 가격은 마지막
// 체결가). 실제 거래소는 maker 주문 하나하나가 별도 체결로 인쇄되므로 사다리를 walking 하면 그 단계
// 수만큼 줄이 생긴다("내 시장가가 체결창에 합쳐서 나온다" 제보). 집계했던 이유는 비용이었다 — 그때는
// 프린트 한 줄이 `spot_trades` 행(INSERT 3 + 보존기간 DELETE 3 rows written)이었다. 2026-10-17 부터 유저 프린트도
// 봇 테이프(JSON 링 버퍼)에 얹으므로(§ userTapeStmt) 줄 수와 무관하게 **UPDATE 한 문장 = 1행**이다. 예전에 테이프를
// 피했던 이유("봇이 매 틱 통째로 덮어써서 유저 체결이 몇 % 사라진다")는 커밋 가드에 테이프 길이를 넣어 막았다
// (§ BotCommitGuard.tapeLen — 유저 체결이 붙은 뒤의 봇 커밋은 진다). 줄 수 상한은 화면 모양 때문에 남긴다.
//
// ⚠⚠ **상한 6 → 20 (2026-09-07)**: 6줄은 사다리 22단계 + 합성 24스텝(최대 46개 가격대)을 8개씩 묶어
// 버려서, 대량 시장가의 체결창이 "가격이 걸어간 모습"이 아니라 뭉개진 6칸으로만 보였다("대량매매했을 때
// 6개까지밖에 안 뜬다"). 20줄이면 46개 가격대를 3개씩 묶는 정도라 sweep 의 모양이 그대로 남는다.
const USER_PRINT_MAX = 20;

/** walking 체결들을 화면에 찍을 프린트로 묶는다. 같은 가격은 한 줄로 합치고(사다리 한 단계 = 한 체결),
 * 그래도 상한을 넘으면 **연속 구간**을 가중평균가로 묶는다(가격이 걸어간 순서는 그대로 유지된다). */
function splitPrints(fills: { price: number; size: number }[], max = USER_PRINT_MAX): { price: number; size: number }[] {
  const merged: { price: number; size: number }[] = [];
  for (const f of fills) {
    if (!(f.size > EPS)) continue;
    const last = merged[merged.length - 1];
    if (last && last.price === f.price) last.size += f.size;
    else merged.push({ price: f.price, size: f.size });
  }
  if (merged.length <= max) return merged;
  // ⚠ 묶을 때는 **정확히 max 칸**으로 나눈다(2026-09-08). 예전엔 `per = ceil(n/max)` 로 구간 크기를 먼저
  // 정하고 그 크기로 잘랐는데, 그러면 줄 수가 `ceil(n/per)` 로 떨어져 **상한의 절반 언저리가 된다** —
  // 실측(prod 시장가 33건): 46개 가격대 → per=3 → **16줄**로, 상한을 6→20 으로 올렸는데도 20줄이
  // 나오는 경우가 없었다("20건인데 적게 나온다" 제보). n=21 이면 per=2 → 11줄로 절반이 되는 것도 같은 이유다.
  // 인덱스를 균등 분할하면 구간 크기가 1 차이로 섞이면서 줄 수는 항상 max 이다.
  const out: { price: number; size: number }[] = [];
  for (let k = 0; k < max; k++) {
    const chunk = merged.slice(Math.floor((k * merged.length) / max), Math.floor(((k + 1) * merged.length) / max));
    if (chunk.length === 0) continue; // merged.length > max 이라 생기지 않지만 방어적으로
    const size = chunk.reduce((a, c) => a + c.size, 0);
    const cost = chunk.reduce((a, c) => a + c.price * c.size, 0);
    out.push({ price: size > EPS ? roundOx(cost / size) : chunk[0].price, size });
  }
  return out;
}

/** 유저 체결을 덧붙일 때 테이프가 이보다 길면(봇이 예산 차단으로 멈춰 아무도 잘라내지 않는 동안) 새 체결로만 다시 시작한다.
 * 봇 커밋은 매번 TAPE_MAX 건(~30KB)으로 잘라내므로 평소엔 닿지 않는다 — 상태 행이 끝없이 커지지 않게 하는 보험이다. */
const TAPE_APPEND_MAX_CHARS = 120_000;
const TAPE_APPEND_SQL = `UPDATE spot_bot_state SET tape_json = CASE
         WHEN tape_json IS NULL OR substr(tape_json, 1, 2) <> '[[' OR substr(tape_json, -2) <> ']]' OR length(tape_json) > ${TAPE_APPEND_MAX_CHARS} THEN ?
         ELSE substr(tape_json, 1, length(tape_json) - 1) || ',' || substr(?, 2) END
       WHERE id = ?`;

/** 유저 프린트들을 체결 테이프 끝에 이어 붙이는 **한 문장**(행 1개, 줄 수와 무관 — § 봇 합성 체결 테이프).
 * ⚠ 시각을 1ms 씩 벌려 찍는다(마지막이 정확히 now) — 같은 ms 에 몰면 (a)정렬이 불안정해 walking 순서가 화면에서
 * 뒤섞이고 (b)클라가 새 체결을 **시각**으로 식별하므로(useTradingStore.dripTrades) 한 건만 새 것으로 보고 나머지를
 * 흘려보내지 않는다. 1ms 씩이라 캔들 버킷은 그대로다(미래로는 절대 안 찍는다).
 * ⚠ 앞부분 잘라내기는 다음 봇 커밋이 한다(appendTape 가 TAPE_MAX 건만 남긴다). */
function userTapeStmt(env: Env, pair: string, prints: { price: number; size: number }[], tapeSide: 'buy' | 'sell', now: number): D1PreparedStatement {
  const n = prints.length;
  const json = serializeTape(prints.map((t, k) => ({ price: t.price, size: t.size, takerSide: tapeSide, createdAt: now - (n - 1 - k), user: true })));
  return env.DB.prepare(TAPE_APPEND_SQL).bind(json, json, pair);
}

/** 체결 목록 = 테이프(봇 + 유저 체결, § displayTape) 최신순.
 * ⚠ 테이프 항목엔 행 id 가 없으므로 (시각, 인덱스) 로 합성 키를 만든다 — 리스트 렌더 key 용도라 유일하면 된다.
 *
 * ⚠⚠ **유저 체결은 상한에 걸려도 잘라내지 않는다(2026-09-08)**: 봇 한 틱이 몰리면(flurry) 프린트를 최대 40건까지
 * 찍으므로, 합쳐서 시간순 상위 `limit`(50)만 남기면 **유저 시장가 한 방의 프린트 16~20줄 중 뒤쪽이 통째로 잘린다**.
 * 게다가 클라는 새 체결을 시각으로만 식별해(`t.time > lastAt`) **한 번 잘린 프린트는 다음 폴링에 다시 실려도 영영
 * 화면에 안 나온다**. 그래서 유저 체결(최대 USER_TAPE_SHOWN 건)을 먼저 담고 남은 자리를 봇 체결로 채운다. */
function mergeRecentTrades(
  tape: TapeTrade[],
  limit: number,
): { id: string; price: number; size: number; takerSide: 'buy' | 'sell' | null; createdAt: number }[] {
  const item = (t: TapeTrade, i: number) => ({
    id: `${t.user ? 'u' : 't'}${t.createdAt}-${i}`,
    price: t.price,
    size: t.size,
    takerSide: t.takerSide,
    createdAt: t.createdAt,
  });
  const users = tape.map(item).filter((_, i) => tape[i].user).slice(-USER_TAPE_SHOWN);
  const bots = tape.map(item).filter((_, i) => !tape[i].user);
  // ⚠ `slice(-0)` 은 배열 전체를 돌려준다 — room 이 0 이면 명시적으로 빈 배열이어야 한다.
  const room = Math.max(0, limit - users.length);
  return [...users, ...(room > 0 ? bots.slice(-room) : [])].sort((a, b) => b.createdAt - a.createdAt);
}

/** 호가창·체결내역 "표시용" 데이터 — 특정 유저의 개인 데이터가 아니라 시장 전체를 보여준다.
 * ⚠ 유저가 OX 에 건 지정가 주문(pending_orders, "미체결" 탭)은 봇 호가(spot_orders)와 완전히
 * 다른 테이블이라 그냥 두면 호가창에 절대 안 나타난다("내가 건 매수가 호가에 안 보인다" 버그의
 * 근본 원인) — 그래서 두 테이블을 UNION 해서 같은 가격대끼리 합산한다. long 지정가=매수 호가,
 * short 지정가=매도 호가. pending_orders 는 취소/체결되면 즉시 그 행이 사라지므로(order.ts/
 * _trading.ts) 별도 동기화 없이 항상 최신 상태가 자동으로 반영된다. */
/** `pending_orders` 한 행(그 페어의 대기 지정가). 한 요청 안에서 **세 군데가 같은 목록을 쓴다** —
 * 봇 틱의 "유저 벽" 판정 · 재호가 직후 sweep · 호가창 표시. 예전엔 셋이 각자 같은 테이블을 다시 읽어
 * `?tick=` 요청 하나가 이 테이블을 **세 번 스캔**했다(§6 "같은 걸 반복해서 다시 읽지 않는다"). */
export interface PendingLite {
  id: string;
  user_id: string;
  side: string;
  price: number;
  size: number;
  reduce_only: number;
  last_fill_at: number | null;
}

/** 통합 폴링(`/api/state?tick=`) 한 요청 안에서 조회 결과를 물려주는 컨텍스트.
 *
 * ⚠ **`null` 은 "모른다"는 뜻이고, 받는 쪽은 그때만 D1 을 읽는다.** 봇 커밋이 경합에서 졌거나
 * sweep 이 실제로 체결을 냈으면 우리가 들고 있는 사다리·대기목록이 이미 낡았으므로 반드시 null 로
 * 되돌려야 한다 — 낡은 스냅샷을 그대로 그리면 호가창에 이미 체결된 물량이 1초 더 남는다. */
export interface TickCtx {
  book: BotBook | null;
  /** 체결 목록용 테이프(§ displayTape — 꼬리 + 최근 유저 체결). 전체가 필요한 곳(<60s 캔들)은 따로 읽는다. */
  tape: TapeTrade[] | null;
  pendings: PendingLite[] | null;
  // ⚠ 아래 둘도 **같은 상태 행에서 나온다**(2026-09-02, 4차 다이어트). 예전엔 `?tick=` 요청 하나가
  // `spot_bot_state` 를 세 번 읽었다 — 봇 틱(전체 행) · loadSpotCandles(live_json) · fetchPrice(ref_price).
  // 봇 틱이 방금 읽고 쓴 값을 그대로 넘기면 뒤의 둘이 사라진다(값도 오히려 정확하다 — 재조회는 방금
  // 커밋한 값을 다시 읽는 것뿐이다).
  live: LiveBars | null; // 진행 중(안 닫힌) 캔들 버킷들 — 차트의 마지막 봉
  /** 대기 묶음(아직 테이블로 안 넘어간 닫힌 1분봉들, § 닫힌 1분봉 묶음) — `live` 와 한 쌍이다(live 가 null 이면 이것도 모른다). */
  pack: string | null;
  ref: number | null; // 이 틱 뒤의 기준가 = OX 체결가 소스
  /** **표시용** 공정가(헤더 현재가) — `ref` 와 달리 sweep 이 대기 지정가를 건드렸어도 봇이 방금 커밋한 값을
   * 그대로 준다(2026-09-23). ⚠ `ref` 는 트리거 판정의 시드라 조금이라도 낡으면 안 돼서 대기 주문이 **하나라도
   * 있으면**(체결이 안 나도) null 이 되는데, 그걸 헤더에 쓰면 대기 주문이 있는 동안 현재가가 봉 종가(마지막
   * 체결가 = bid/ask)로 떨어져 3초마다 오는 mark 와 번갈아 깜빡인다. 낡아도 최대 한 폴링(1초)이다. */
  mark: number | null;
  /** 테이프 전체(링 버퍼 JSON 문자열, `live` 와 같은 시점) — 1초봉 등 <60s 캔들을 다시 읽지 않고 만든다(§ latestCandlePlan). null = 모른다. */
  tapeJson: string | null;
}

/** "아무것도 모른다" — 받는 쪽은 전부 직접 읽는다. */
const unknownCtx = (): TickCtx => ({ book: null, tape: null, pendings: null, live: null, pack: null, ref: null, mark: null, tapeJson: null });

/** 대기 지정가 목록 → 가격대별 합계(봇의 "유저 벽" 판정용). 예전엔 이걸 SQL `GROUP BY` 로 따로 읽었다.
 * `readyAt` = 그 가격대에서 **가장 먼저 다시 체결될 수 있는 시각**(부분 체결된 주문은 § PARTIAL_FILL_COOLDOWN_MS 뒤) —
 * 봇이 벽 가격에 흡수 호가를 낼지 정할 때 쓴다(§ simulateTick). */
function wallsOf(pendings: PendingLite[]): WallRow[] {
  const m = new Map<string, WallRow>();
  for (const p of pendings) {
    const k = `${p.side}|${p.price}`;
    const ready = p.last_fill_at == null ? 0 : p.last_fill_at + PARTIAL_FILL_COOLDOWN_MS;
    const cur = m.get(k);
    if (cur) {
      cur.size += p.size;
      cur.readyAt = Math.min(cur.readyAt, ready);
    } else m.set(k, { side: p.side, price: p.price, size: p.size, readyAt: ready });
  }
  return [...m.values()];
}

export async function loadSpotMarket(env: Env, uid: string, pair: string, ctx?: TickCtx) {
  // `mine` = 그 가격대에 이 유저가 걸어둔 물량. 호가창에서 내 주문을 티나게 표시하려면 합계만으론
  // 알 수 없어서(봇 물량과 섞임) 유저 소유분을 따로 합산해 내려준다.
  // ⚠ 예전엔 봇 호가(spot_orders)와 유저 지정가(pending_orders)를 SQL 에서 UNION ALL 로 합쳤는데,
  // 봇 사다리가 JSON 한 칸으로 옮겨간 뒤로는 **봇 쪽은 메모리에서** 합친다(§ BotBook). 유저 지정가는
  // 여전히 테이블이라 SQL 로 가격대별 집계만 받아온다.
  // ⚠ `ctx` 가 있으면 **그 요청의 봇 틱이 이미 읽어둔 값**을 그대로 쓴다(2026-08-26) — 통합 폴링에서
  // 상태 행과 `pending_orders` 를 각각 두 번·세 번 읽던 것을 한 번으로 줄인다(§ PendingLite).
  const [stateRow, pendingRows] = await Promise.all([
    ctx?.book && ctx.tape
      ? Promise.resolve(null)
      : env.DB.prepare('SELECT book_json, tape_json FROM spot_bot_state WHERE id = ?').bind(pair).first<{ book_json: string | null; tape_json: string | null }>(),
    ctx?.pendings
      ? Promise.resolve(null)
      : env.DB
          .prepare(
            `SELECT side, limit_price AS price, SUM(size) AS size, SUM(CASE WHEN user_id = ? THEN size ELSE 0 END) AS mine
         FROM pending_orders WHERE symbol = ? GROUP BY side, limit_price`,
          )
          .bind(uid, pair)
          .all<{ side: string; price: number; size: number; mine: number }>(),
  ]);

  const book = ctx?.book ?? parseBook(stateRow?.book_json);
  // ctx 로 받은 원본 목록은 가격대별로 여기서 합산한다(SQL GROUP BY 를 대신).
  const userLevels =
    pendingRows?.results ??
    (() => {
      const m = new Map<string, { side: string; price: number; size: number; mine: number }>();
      for (const p of ctx!.pendings!) {
        const k = `${p.side}|${p.price}`;
        const cur = m.get(k);
        if (cur) {
          cur.size += p.size;
          cur.mine += p.user_id === uid ? p.size : 0;
        } else {
          m.set(k, { side: p.side, price: p.price, size: p.size, mine: p.user_id === uid ? p.size : 0 });
        }
      }
      return [...m.values()];
    })();
  // 같은 가격대는 봇/유저 물량을 합산해 한 줄로(예전 SQL 의 GROUP BY price 와 동일).
  const merge = (levels: BookLevel[], userSide: string, desc: boolean) => {
    const acc = new Map<number, { price: number; size: number; mine: number }>();
    const add = (price: number, size: number, mine: number) => {
      const cur = acc.get(price);
      if (cur) {
        cur.size += size;
        cur.mine += mine;
      } else {
        acc.set(price, { price, size, mine });
      }
    };
    for (const l of levels) if (l.size > EPS) add(l.price, l.size, 0);
    for (const p of userLevels) if (p.side === userSide) add(p.price, p.size, p.mine);
    return [...acc.values()].sort((a, b) => (desc ? b.price - a.price : a.price - b.price)).slice(0, BOOK_LIMIT);
  };
  const bids = merge(book.bids, 'long', true);
  const asks = merge(book.asks, 'short', false);

  return {
    book: { bids, asks },
    // 봇 합성 체결은 상태 행의 링 버퍼(tape_json), 유저 체결은 테이블 — 시간순으로 합쳐 최근 50건
    // (클라 표시 개수 상한과 동일). ⚠ 위 SQL 의 `LIMIT 30` 은 일부러 그대로 둔다 — 테이프는 상태 행 안의
    // JSON 이라 몇 건을 쓰든 읽기가 안 늘지만, 테이블 쪽을 늘리면 그만큼 D1 읽기가 늘어난다(1초 폴링).
    // 한 시간 안에 유저 체결이 30건을 넘는 드문 경우에만 그 뒤쪽이 목록에서 빠진다.
    trades: mergeRecentTrades(ctx?.tape ?? displayTape(stateRow?.tape_json), TRADES_SHOWN),
  };
}

// ── 마켓메이커 봇(합성 시세·호가·체결 생성) ──────────────────────────
// 예약된 봇 유저 2명이 폴링 시점마다(요청이 들어올 때만) 기준가를 랜덤워크로 살짝 움직이고 그
// 주변에 매수/매도 지정가 사다리를 깐다. 유저 주문은 이 호가를 실제로 walking 매칭한다.
//
// ⚠ DB I/O 최소화(재작성): 예전엔 한 틱에 봇 호가 16개를 "개별 batch 로 취소"(16 왕복)하고 다시
// 16개를 "개별 placeBotOrder"(각각 매칭 SELECT 2회+쓰기 = 32 왕복)로 깔아 한 틱에 수십~100+
// 문장/수십 왕복이 나갔다. 지금은 (취소 1문 + 사다리 16문 + 합성체결 1문 + 기준가 1문)을 단 하나의
// batch(왕복 1회)로 처리한다. 게이트 통과(재호가) 틱이 아니면 DB read 1회로 즉시 반환한다.
//
// ⚠ 봇 호가는 잔고 에스크로를 하지 않는다 — 호가를 걸 때 잠그고 취소할 때 환불하는 왕복이 틱마다
// 수십 번씩 나가는데, 봇은 무한 유동성 공급자라 "돈이 모자라 호가를 못 깐다"는 상태가 애초에 없다.
// 유저↔봇 체결의 물량 소비만 조건부 UPDATE 로 원자 처리하면 된다(matchLimitPendingAgainstBook 등).
// 단, **체결된 뒤의 재고/현금 정산은 한다**(botFillStmts) — 에스크로(사전 잠금)와 달리 이미 도는
// batch 에 문장 하나가 얹힐 뿐이라 왕복이 늘지 않고, 그래야 봇 잔고가 실제 매매를 반영한다.
// 정산에 잔고 가드는 없다(무한 풀 — 음수 허용). 봇은 랭킹에서 제외되므로 이 숫자가 순위를 흔들지 않는다.
// 재호가(requote) 주기 — 짧을수록 기준가·호가·체결 테이프가 자주 갱신되고, 크로스되는 유저 주문이
// 그만큼 빨리 체결된다(sweepRestingOxPendings 가 매 재호가 직후 도므로). 체결 딜레이를 줄이려고
// 3~8s → 0.9~2.2s → 0.45~1.1s 로 단계적으로 낮췄다 — runMarketMaker 는 /api/spot 폴링 시점에만 불리므로
// 실질 주기는 max(게이트, 폴링간격)이고, 프론트 폴링(useSpotPoll)도 1s 라 게이트가 그보다 낮으면
// 사실상 "매 폴링(1s)마다 재호가+대기 지정가 sweep" → OX 를 보고 있으면 지정가가 ~1초 안에 체결된다.
// ⚠ 상한은 프론트 폴링 간격(1s)보다 **낮게** 유지할 것. 1100ms 였을 때는 게이트가 1000ms 를 넘게
// 뽑히는 ~15% 의 폴링이 아무 일도 못 하고 돌아가(now-last < gate) 호가·체결·기준가가 그 초에 멈춰
// 보였다("1초마다 갱신"이 아니라 가끔 2초). 950ms 면 1초 폴링은 항상 통과한다. 하한(450ms)은 그대로 —
// 동시 접속이 많을 때의 **최대 틱 레이트(=쓰기 상한)** 를 정하는 값이라 건드리면 예산이 흔들린다.
const BOT_TICK_MIN_MS = 450;
const BOT_TICK_MAX_MS = 950;
// 한 틱에 까는 매수/매도 각각의 호가 단계 수(호가창 깊이).
// ⚠ 봇 계정이 2개뿐이라 "여러 사람이 만든 시장"처럼 보이려면 계정 수가 아니라 **한 봇이 촘촘하게
// 여러 개를 까는 것**으로 밀도를 만들어야 한다(계정을 늘려도 spot_orders 행이 늘 뿐 화면상 차이는
// 같다 — 호가창은 가격대별 합계만 보여주므로). 8단계는 스프레드 근처 몇 줄만 차서 휑했다.
const BOT_LEVELS_PER_SIDE = 22;

// ⚠ 한 틱에 찍는 합성 체결의 개수·평균 크기 — 예전엔 5~45 짜리 1건이라 캔들 거래량이 수백에 그쳤다
// ("봇이 쫄보"). 실제 시장처럼 보이도록 매 틱 여러 건을 찍는다(테이프도 붐비고 거래량도 유의미).
// 아래 심리 모델이 국면·변동성에 따라 이 값에 배수를 걸어 "패닉엔 거래량 폭증, 잔잔할 땐 한산"을 만든다.
//
// ⚠⚠ 크기는 **평균값 하나**만 정하고 실제 수량은 `orderSize` 의 계층 분포에서 뽑는다(2026-08-31).
// 예전엔 `uniform(1000, 8000)` 이라 체결 수량이 죄다 네 자리에 뭉쳐 있어서 **개미와 세력이 구분되지
// 않았다**("수량이 네 자리 아니면 다섯 자리로만 나온다" 제보) — 실제 테이프는 100개짜리와 20만개짜리가
// 섞여 흐른다. 겸사겸사 **건수를 2배로 늘리고 평균 크기를 절반으로** 낮췄다: 개미 체결이 실제로 보이려면
// 건수가 있어야 하고, 곱이 그대로라 **캔들 거래량(=차트 히스토그램 스케일)은 변하지 않는다**.
// 테이프는 링 버퍼 JSON 이라 건수를 늘려도 D1 쓰기·읽기는 그대로 1행이다(§6).
// ⚠⚠ 2026-09-23 부터 건수는 "틱당 6~14 균등"이 아니라 **business time 1단위당 평균 10건의 Poisson** 이다
// (§ 관심도 — 관심도가 낮으면 체결이 없는 초가 흔하고, 몰리면 1초에 수십 건). 관심도 1 의 3초 틱이 예전
// 한 틱과 같은 평균 건수를 갖도록 예전 범위의 중간값을 그대로 썼다.
const BOT_TRADES_PER_UNIT = 10;
// ⚠ 2,250 이 아니라 2,370 인 이유: 건수 clamp 상한이 12 → 26 으로 바뀌어 거래량이 폭증하는 국면
// (sizeMult > 6.8)에서 옛 공식보다 5% 낮게 잘린다. 같은 심리 경로로 대조해 그만큼 올려 맞췄다
// (실측 틱당 거래량 전 95,049 → 후 94,9xx). 캔들 거래량이 배포 전후로 달라 보이면 안 된다.
const BOT_TRADE_MEAN = 2370;
// ── 체결 미세구조(테이프) 파라미터 ─────────────────────────────────────────
/** 한 틱이 찍을 수 있는 체결 건수 상한. 테이프는 상태 행의 JSON 링 버퍼라 **건수를 늘려도 D1 쓰기·읽기는
 * 1행 그대로**다(§6). 상한을 26 → 40 으로 올린 건 아래 군집(flurry)의 꼬리를 자르지 않기 위한 것이다
 * (자르면 평균이 깎여 캔들 거래량이 조용히 줄어든다). */
const PRINTS_PER_TICK_MAX = 40;
/** 체결 도착의 군집 — 낮은 확률로 몰리는 틱. ⚠ FLURRY_MEAN 으로 나눠 **기대 건수는 불변**으로 둔다. */
const FLURRY_CHANCE = 0.18;
const FLURRY_MULT = 2.05;
const LULL_MULT = 0.77;
const FLURRY_MEAN = FLURRY_CHANCE * FLURRY_MULT + (1 - FLURRY_CHANCE) * LULL_MULT;
/** 주문 쪼개기(아이스버그·TWAP) — 큰 주문 하나를 잘게 나눠 **같은 방향·비슷한 수량**으로 연달아 낸다.
 * 실제 테이프에서 "지금 누가 계속 사고 있다"를 알아보는 가장 흔한 단서다(2,384 / 2,391 / 2,384 / 2,370 …).
 * 예전엔 매 프린트가 완전히 독립 추출이라 고래 한 건 뒤에 개미 한 건이 오는 식이어서, 테이프를 아무리
 * 들여다봐도 **한 사람의 의도가 이어지는 모습**이 없었다(사람이 아니라 주사위가 내는 주문처럼 보였다).
 * ⚠⚠ 쪼갤지 말지는 **뽑힌 수량과 무관하게** 정해야 한다 — "큰 주문일 때만 쪼갠다"로 조건을 걸면 자식
 * 프린트의 주변분포가 큰 쪽으로 조건화돼(E[크기 | 큰 주문] > 평균) **캔들 거래량이 조용히 늘어난다**
 * (§ "평균 보존" 불변식). 무조건 뽑으면 각 프린트의 주변분포가 그대로 `orderSize` 라 총량이 정확히
 * 보존되고, 자식 절반은 개미 크기(= 손으로 여러 번 누르는 사람)·40건에 1건은 고래의 분할 매집이 된다.
 * ⚠ 예전의 `FLOW_PERSIST`(같은 방향이 이어질 확률 0.2)는 사실 이 현상의 **조잡한 대용품**이었다 —
 * "왜 같은 방향이 이어지는가"를 설명하지 못한 채 숫자만 있었다. 원인을 모델에 넣었으므로 그 상수는
 * 아예 지웠다(방향은 매 건 국면 편향 `buyProb` 에서 새로 뽑고, 이어짐은 부모 주문이 만든다). 실측
 * 전환율은 28.2% → 25.8% 로 실제 테이프 수준(25~40%)을 유지한다. */
const SLICE_CHANCE = 0.2;
const SLICE_MIN = 2;   // 자식 최소 건수
const SLICE_RAND = 4;  // 자식 수 = SLICE_MIN + floor(rand × SLICE_RAND)
const SLICE_JITTER = 0.12; // 자식끼리의 크기 흔들림(완전히 똑같으면 그것도 기계적이다)
/** 최우선 매수/매도호가의 half-spread — 사다리 최상단(`SPREAD_BASE`)과 **같은 값**이어야 체결이 호가 자리에 찍힌다.
 * ⚠ 2026-09-23 0.0006 → 0.00035(아래 SPREAD_BASE 참고) — 둘을 따로 바꾸면 체결이 호가 안쪽/바깥에 찍힌다. */
const MICRO_HALF_SPREAD = 0.00035;
/** 큰 체결이 사다리를 파고드는 깊이 계수(수량 √배에 비례)와 그 상한. ⚠ 가격 거리라 **쓰는 자리에서** 진폭에 맞춘다
 * (× √MOVE_SCALE, 스톱헌팅과 같은 규칙 — 2026-09-23). 예전 값 그대로면 한산한 시장에서도 고래 한 건이 봉을 0.5% 넘게
 * 찢어, 공정가는 0.06% 움직이는데 1분봉은 0.4% 인 "조용한데 봉만 큰" 차트가 됐다.
 * ⚠ 여기서 곱하면 안 된다 — MOVE_SCALE 은 아래에 정의돼 있어 모듈 초기화 시점엔 아직 없다(TDZ 예외 또는 번들러가
 * var 로 바꾸면 NaN → 체결가 전부 NaN). 모듈 상수끼리는 **위에 정의된 것만** 참조할 것. */
const MICRO_DIG = 0.0009;
const MICRO_DIG_MAX = 0.008;
/** 틱 안의 mid(호가 중간값)가 목표 가격 경로를 따라가는 속도.
 * ⚠⚠ mid 를 **상태로 들고 흐름이 밀도록** 해야 한다(2026-09-07). 처음엔 매 체결마다 목표 경로에서
 * 곧바로 `walk × (1 ± 스프레드)` 를 계산했는데, 그러면 큰 매수가 파고든 뒤 다음 작은 매수가 **더 낮은
 * 가격**에 찍혀 "상승틱인데 빨강"이 된다(실측 라벨-가격 불일치 18.7%). 실제 사다리는 소비된 만큼
 * 최우선호가가 밀려 있고 마커가 채워 넣을 때까지 그 자리를 유지한다 — 그래서 밀린 mid 를 들고 다니며
 * 목표 경로가 그걸 서서히 되돌리게 한다. 같은 방향 체결이 이어지면 가격은 **단조**로 걸어간다. */
const MICRO_MID_FOLLOW = 0.35;
/** MICRO_MID_FOLLOW 가 정의된 기준 건수 — 건수가 이보다 적으면 건당 더 많이 따라간다(§ simulateTick follow). */
const MICRO_FOLLOW_REF = 12;
/** 스톱 헌팅(꼬리) — business time 1단위당 발생률과 크기(실효 변동성 배수, × √MOVE_SCALE). */
const HUNT_CHANCE = 0.012;
const HUNT_MIN = 0.0018;
const HUNT_RAND = 0.006;
/** 틱 내부 체결 시각을 펼 창(ms)과 틱 사이의 최소 간격. ⚠ **창 ≤ 간격** 이어야 한다 — 넘으면 다음 틱의
 * 체결과 시각이 뒤섞여 테이프 정렬이 깨진다(예전 `now + i` 는 건수가 11 을 넘으면 그렇게 됐다). */
const TICK_PRINT_SPAN_MS = 10;
const TICK_SPACING_MS = 10;
/** 틱 시각 출발점이 벽시계보다 앞설 수 있는 한도(§ runBotTicks). */
const TS_SEED_MAX_AHEAD_MS = 2000;
/** 호가 한 단계(가격대)의 평균 물량 — 이것도 여러 주문의 합으로 만든다(아래 placeQuote). */
const BOOK_LEVEL_MEAN = 6450;
// ── 호가창의 지속(resting)과 취소(cancel) ─────────────────────────────────────
/** 최우선호가 근처 / 가장 깊은 자리의 주문이 business time 1단위에 **취소·재호가될 확률**(§ simulateTick perPace). 사람이 만드는 호가창엔
 * 성격이 다른 두 종류가 섞여 있다 — 초 단위로 넣고 빼는 마켓메이커(최우선호가 경쟁)와, 걸어두고
 * 기다리는 지정가(깊은 자리, 몇 분씩 그대로 앉아 있다). 예전엔 매 틱 사다리를 통째로 새로 뽑아서
 * 사실상 **둘 다 100%** 였다(§ simulateTick 사다리). */
const QUOTE_CHURN_TOP = 0.55;
/** 사다리의 기하 — 최우선호가 스프레드 / 레벨 간격 / 레벨마다 실리는 지터. ⚠ 슬롯 귀속 판정
 * (§ placeQuote)이 이 값들로 구간을 계산하므로 **한 곳에만** 적는다: 예전엔 목표가 계산과 최대 거리
 * 계산이 각자 0.0006/0.00055/0.0004 를 적고 있어서, 한쪽만 고치면 살아있는 주문이 조용히 버려진다. */
// ⚠ SPREAD_BASE 는 2026-09-23 에 0.0006 → 0.00035. 격자 스냅(바깥쪽 floor/ceil)·스프레드 배수·한산 가산이 얹혀
// 실측 최우선 스프레드가 0.28~0.31% 였다 — 움직임이 크던 시절엔 가려졌지만, 관심도 도입 후 한산한 시장의 1분봉이
// 스프레드(호가 바운스) 폭에 묶여 공정가보다 몇 배 커 보였다. 지금 실측 ~0.15%(밈코인 수준). MICRO_HALF_SPREAD 와 같은 값.
const SPREAD_BASE = 0.00035;
const LEVEL_STEP = 0.00055;
const LEVEL_JITTER = 0.0004;
const LEVEL_HALF_STEP = LEVEL_STEP / 2;
const QUOTE_CHURN_DEEP = 0.06;
/** 살아남은 주문의 물량이 조금 바뀔 확률·폭(일부 취소 / 같은 자리에 추가 주문).
 * ⚠ 배수의 평균이 정확히 1 이어야 총 유동성이 보존된다. */
const QUOTE_RESIZE_CHANCE = 0.3;
const QUOTE_RESIZE_RAND = 0.22;
const BOT_BURST_TICKS = 12; // cron 이 접속 유무와 무관하게 한 번에 몰아 돌리는 틱 수(시장이 계속 살아있게)
// ⚠ cron 백오프 — "마지막 재호가가 이만큼 이내면 유저 폴링이 클럭 역할을 하는 중"으로 본다.
// /api/spot 폴링은 1초 주기라 보고 있는 동안엔 last_run 이 항상 몇 초 이내다. 반대로 cron 이 직접 찍은
// last_run 은 다음 cron 때 60초 전이므로 두 경우가 섞이지 않는다.
const POLL_ACTIVE_MS = 20_000;
const BURST_MIN_TICKS = 4; // 폴링이 돌고 있을 때 cron 이 얹는 최소 틱(cron 라운드당 1틱)

/**
 * cron 버스트가 이번에 돌 틱 수 — 유저 폴링이 이미 클럭 역할을 하고 있으면 최소치로.
 * ⚠⚠ 판정에 쓰는 `last_run` 은 **이 버스트가 커밋하기 전에 읽은 값**이어야 한다. 예전엔 cron 이 버스트를 여러
 * 라운드 돌았고, 라운드마다 판정하면 직전 라운드가 찍은 자기 `last_run` 을 보고 "방금 누가 폴링했네"로 오판해
 * 아무도 없을 때도 물러났다(실측: 분당 12틱이어야 할 것이 4~9틱). 지금은 실행당 한 라운드이고, 판정을 버스트가
 * 어차피 읽는 상태 행으로 한다 — 예전처럼 `last_run` 만 읽는 쿼리를 페어마다 따로 날릴 이유가 없다(2026-10-01).
 */
function burstTicks(lastRun: number, budget: number): number {
  return Date.now() - lastRun < POLL_ACTIVE_MS ? Math.min(budget, BURST_MIN_TICKS) : budget;
}

// ⚠ `spot_trades` 보존 기간 — 2026-10-17 부터 아무도 이 테이블에 쓰지 않는다(유저 체결도 테이프로, § userTapeStmt).
// 남은 옛 행을 치우는 DELETE 만 봇 커밋에 가끔 얹혀 있고, 다 지워진 뒤엔 지울 게 없어 비용 0 이다. 읽는 곳도 없다.
const TRADE_RETENTION_MS = 6 * 3600 * 1000;
// 프루닝을 매 틱 넣으면 배치 문장만 늘어난다(지워지는 총량은 어차피 같다) — 가끔만 넣어 잘라낸다.
const TRADE_PRUNE_CHANCE = 0.05; // ≈20틱마다 1회

/** 체결 목록에 다시 싣는 유저 체결의 시간 범위(§ displayTape) — 클라는 1초마다 받아 자기 버퍼에 쌓으므로
 * 이보다 오래된 건 이미 받아 갔다. (예전엔 `spot_trades` 를 읽을 때 거는 범위였다 — 2026-08-20 에 1시간 → 3분으로
 * 줄여 읽기의 41% 를 걷어냈고, 2026-10-17 부터는 그 조회 자체가 없다.) */
const TRADE_VIEW_WINDOW_MS = 3 * 60 * 1000;

// ── 봇 매매 심리 모델 ─────────────────────────────────────────────────────
// ⚠⚠⚠ **2026-10-28 — 방향은 읽히지 않는다(마팅게일). 아래 옛 설명보다 이 문단이 우선한다.**
// 제보: "차트 움직임이 너무 예측 가능하다, 좀만 눈치보면 돈을 불릴 수 있겠다". 재 보니 사실이었다(`npm run sim:edge`):
// 10초 모멘텀 → 다음 10초 상관 0.58, 5~20분 이평에서 벌어진 만큼 반대로 타면 평균 35~60bp(VIP0 시장가 왕복 비용 ~26bp 를
// 넘는다). 원인은 기대수익률을 움직이는 항이 전부 **유저가 볼 수 있는 것**(최근 가격 경로)에서 나왔기 때문이다 — 추세(drift)
// AR(1)·국면 bias·돌파 추격/손절 연쇄 킥·코일 해제 킥(모멘텀), 적정가 되돌림·저항/지지 마찰·라운드넘버 자석(되돌림).
// 지인끼리 수익률을 겨루는 곳이라 방향이 읽히면 그게 곧 공짜 돈이다. 그래서 지금은:
//   · **이번 틱의 기대수익률은 언제나 정확히 0** 이다(`E[다음 공정가] = 지금 공정가`, 산술 — 선물 손익이 가격에 선형이라
//     산술 마팅게일이어야 어떤 전략도 기대값이 0 이다). 노이즈·팻테일·점프·뉴스가 전부 부호 대칭이다.
//   · 심리(국면·탐욕/공포·고저점·라운드넘버)는 **크기와 모양만** 바꾼다 — 변동성·거래량·호가 두께·체결 성격·관심도.
//     저항/지지와 라운드넘버는 "끌어당김"이 아니라 그 근처에서 **변동성이 죽는 것**(머뭇거림)으로, 돌파·코일 해제·뉴스는
//     방향 킥이 아니라 **변동성·관심도 폭발**(+ 부호가 반반인 점프)로 바뀌었다. 변동성은 뭉쳐도(=크기는 읽혀도) 선형 손익엔
//     엣지가 안 생긴다.
//   · `drift` 칸은 이제 **군중이 체감하는 추세**(실현 수익률의 지수평균)다 — 심리·국면 전이의 입력일 뿐 가격엔 안 들어간다.
// ⚠ 추세·급등락은 여전히 보인다 — 랜덤워크는 모든 시간 규모에서 추세처럼 보이고, 관심도·변동성이 뭉쳐 큰 봉이 몰려 나온다.
//   다만 **이어질지 꺾일지가 반반**이다. 예전 sim 합격선(추세효율 0.55↑·acf1 ≈ 0.5·되돌려주는 몫)은 바로 그 예측 가능성을
//   목표로 삼은 것이라 폐기했다. 새 항을 넣을 땐 "이 항의 기대값이 유저가 볼 수 있는 무엇에 따라 달라지나"를 먼저 물을 것 —
//   달라진다면 그건 엣지다. 바꿨으면 `npm run sim:edge`(합격선: 관측 신호 |IC| ≤ 0.02).
//
// ⚠ 예전 기준가는 `ref * (1 + (rand-0.5)*0.012)` 짜리 **IID 랜덤워크** 하나였다 — 추세도, 변동성 뭉침도,
// 과열도 공포도 없는 무특징 노이즈. 매 틱이 직전과 완전히 독립이라 차트에 읽을 구조가 아예 없었고
// ("사람 심리가 안 들어간 매매라 노잼"), 어떤 분석도 무의미했다. 지금은 실제 시장에서 관찰되는 정형화된
// 사실(stylized facts)을 작은 상태기계로 재현한다 — 상태는 spot_bot_state 행에 얹어 틱 사이에 지속된다:
//   1. 추세 지속(momentum)   — 수익률이 AR(1) 자기상관 → 한 번 잡힌 방향이 여러 틱 이어진다
//   2. 변동성 클러스터링      — vol 이 AR(1) → 잔잔한 구간과 거친 구간이 뭉치고, 드물게 "뉴스" 충격
//   3. 과열 후 평균회귀       — 적정가(anchor)에서 벌어질수록 되돌림이 제곱으로 강해진다(고점 공포/저점 매수)
//   4. 탐욕-공포 국면 전환    — calm→rally→euphoria→panic→capitulation→… 하락이 상승보다 빠르고 거칠다
// 여기에 라운드넘버 자석(심리적 지지/저항), 팻테일(급등락), 그리고 거래량·체결 방향·호가 스프레드가
// 국면에 함께 반응하는 것까지 묶었다. 전부 결정론적 알고리즘이다(LLM 아님).
//
// ⚠ 2026-08-12 확장 — "탐욕과 공포를 더 반영해달라". 위 1~4 는 **가격의 통계적 성질**이지 사람의
// 행동이 아니었다: 군중 심리(sentiment)가 사실상 최근 수익률의 즉석 함수라 자기 관성이 없었고
// (=탐욕이 쌓였다 꺼지는 "무드"가 아니었다), 시장이 **최근 고점/저점을 기억하지 않아** 저항 돌파나
// 지지 붕괴 같은 사람이 읽는 사건이 아예 없었다. 그래서 다음 넷을 더했다:
//   5. 무드의 관성·군집(herding) — sentiment 가 자기 자신을 되먹임하되 극단에서 포화(logistic)
//   6. 고점/저점 기억(peak/trough) — 서서히 잊히는 최근 고점·저점. 탐욕/공포 게이지의 기준이자,
//      **돌파 추격(FOMO)·지지 붕괴 손절 연쇄(stop cascade)** 라는 두 사건의 방아쇠
//   7. 레버리지 효과 — 떨어질 때 변동성이 커진다(공포는 시끄럽고 탐욕은 조용하다)
//   8. 투매(capitulation) 국면 — 공포가 극단이면 panic 이 한 번 더 폭발했다가 3~5틱 만에 소진되고
//      반등한다(V 바닥). 여기에 호가 **깊이의 비대칭**(공포장엔 매수벽이 얇아지고 매도벽이 두꺼워진다)을
//      더해, 심리가 가격뿐 아니라 **유동성**으로도 드러나게 했다.
type Regime = 'calm' | 'rally' | 'euphoria' | 'pullback' | 'panic' | 'capitulation';

export interface BotState {
  /** 봇의 공정가(mid). ⚠ **틱에 스냅하지 않은 값**이다(2026-09-23) — 관심도가 낮은 틱은 한 번에 한 틱(0.01~0.1%)도
   * 안 움직이는데, 매 틱 반올림하면 그 작은 이동이 전부 버려져 가격이 제자리에 얼어붙는다. D1 의 `ref_price` 에는
   * 반올림한 값을, 원본은 `fair` 컬럼에 둔다(§ toBotState). */
  ref: number;
  drift: number;      // 추세 강도(business time 1단위당 기대수익률)
  vol: number;        // 변동성 배수
  sentiment: number;  // 군중 심리 -1(공포) ~ +1(탐욕)
  anchor: number;     // 완만히 따라오는 "적정가"
  regime: Regime;
  regimeTicks: number; // 현재 국면의 나이 — ⚠ 틱 수가 아니라 **business time 누적**(소수)이다
  peak: number;       // 서서히 잊히는 최근 고점(저항·FOMO 기준, 0=미초기화)
  trough: number;     // 서서히 잊히는 최근 저점(지지·손절연쇄 기준, 0=미초기화)
  interest: number;   // 관심도 — 시장 시간이 흐르는 속도(§ 관심도, 0=미초기화 → 목표값에서 시작)
  hype: number;       // 느린 관심(며칠짜리 화제성, 평균 ~1, 0=미초기화)
}

// ⚠⚠ 2026-10-28: 국면은 **방향을 갖지 않는다**(§ 위 마팅게일 문단) — 예전의 bias(국면 드리프트)·takerBias(체결 방향 편향)
// 칸은 지웠다. 국면 이름은 "어떤 가격 경로 뒤에 오는 시장의 성격"(급락 뒤의 공포장은 거칠고 붐비고 매수벽이 얇다)이고,
// 그 다음 방향은 반반이다. 아래 설명의 bias·takerBias 언급은 그 시절 기록이다.
// 국면별 성격. volMult=변동성 배수, sizeMult=거래량 배수, minTicks=최소 지속 틱(국면이 1틱만에 튕기지 않게),
// exit=최소 지속을 넘긴 뒤 매 틱 국면을 벗어날 기본 확률(평균 지속 ≈ minTicks + 1/exit),
// bidDepth/askDepth=호가 사다리 물량 배수(공포장엔 매수벽이 사라지고 매도벽이 쌓인다),
// spread=호가 스프레드 배수(거친 국면일수록 마켓메이커가 물러난다).
// ⚠ 비대칭: panic 은 euphoria 보다 |bias|·volMult·sizeMult 가 모두 크다 — 실제 시장처럼 "떨어질 땐
// 빠르고 거칠게, 오를 땐 느리게".
//
// ⚠⚠ **2026-08-26 재설계 — "국면이 10초짜리라 추세가 안 보였다"**. 예전 값은 minTicks 2~8 에 전이
// 확률이 매 틱 13~35% 라 **한 국면의 평균 수명이 ~10틱**이었다(접속 중이면 10초, cron 만 돌면 50초).
// 그 사이 rally 가 만드는 이동은 0.00085×10 ≈ 0.85% 인데 같은 시간의 노이즈가 그와 비슷하거나 커서,
// 국면은 이름만 있고 **차트에는 방향이 안 보였다** — 유저 표현으로 "사팔사팔 빠르게 하면서 느리게
// 상승추세거나 느리게 하락추세". 지금은 국면 수명을 **한 자릿수 배로** 늘리고(평균 60~180틱) bias 를
// 키워, 한 국면이 지나가면 봉 여러 개짜리 방향성 구간이 남는다.
// ⚠ bias 는 국면 점유율로 가중하면 합이 거의 0 이 되도록 맞춰져 있다 — 안 맞추면 틱마다 미세한 편향이
// 누적돼 며칠 만에 가격이 0 으로 붕괴하거나 발산한다(초기 튜닝에서 실제로 5일 만에 -40% 편향이 나왔다).
// ⚠⚠ 2026-09-23: "합이 0" 은 **기준선 tether 가 가려준 착시**였다 — tether 를 끄니 +27e-6/틱이었다. 지금은
// rally·euphoria 를 4.6% 낮추고 잔차를 DRIFT_TRIM 으로 지워 tether 없이 0 이다(§ DRIFT_TRIM).
// 값을 바꿀 땐 반드시 시뮬레이션으로 장기 안정성을 다시 확인할 것(`npm run sim:bot`).
// heat=그 국면일 때 관심도 목표 배수(패닉·광기엔 사람이 몰린다), buzz=그 국면에 **들어서는 순간** 관심도에
// 얹히는 충격(로그) — 둘 다 벽시계 쪽(§ 관심도)이라 business time 동역학(=가격 경로의 성질)은 안 바꾼다.
// ⚠ bias 는 이 표에 적힌 값 × MOVE_SCALE 로 쓰인다(§ MOVE_SCALE) — 여기 숫자는 예전 진폭 기준 그대로다.
const REGIME_PARAMS: Record<
  Regime,
  {
    volMult: number;
    sizeMult: number;
    minTicks: number;
    exit: number;
    bidDepth: number;
    askDepth: number;
    spread: number;
    heat: number;
    buzz: number;
  }
> = {
  calm:         { volMult: 0.72, sizeMult: 0.50, minTicks: 60, exit: 0.007, bidDepth: 1.10, askDepth: 1.10, spread: 0.90, heat: 0.75, buzz: 0 },
  rally:        { volMult: 1.05, sizeMult: 1.45, minTicks: 45, exit: 0.011, bidDepth: 1.30, askDepth: 0.80, spread: 0.95, heat: 1.15, buzz: 0.15 },
  euphoria:     { volMult: 1.85, sizeMult: 3.10, minTicks: 20, exit: 0.022, bidDepth: 1.55, askDepth: 0.45, spread: 1.25, heat: 2.2,  buzz: 0.4 },
  pullback:     { volMult: 1.25, sizeMult: 1.15, minTicks: 40, exit: 0.014, bidDepth: 0.85, askDepth: 1.20, spread: 1.05, heat: 1.05, buzz: 0.1 },
  panic:        { volMult: 2.70, sizeMult: 3.60, minTicks: 16, exit: 0.045, bidDepth: 0.45, askDepth: 1.55, spread: 1.55, heat: 2.5,  buzz: 0.55 },
  capitulation: { volMult: 3.70, sizeMult: 6.00, minTicks: 6,  exit: 0.130, bidDepth: 0.25, askDepth: 1.85, spread: 2.10, heat: 3.5,  buzz: 0.8 },
};

// ── 시장의 하루 리듬(세션·주말) ─────────────────────────────────────────────
// ⚠ 여기까지의 모델은 **정상(stationary)** 이었다 — 새벽 4시의 시장과 저녁 11시의 시장이 통계적으로
// 완전히 같았다. 그런데 사람이 모여 만드는 시장에서 제일 먼저 눈에 띄는 규칙성이 바로 하루 리듬이다:
// 아시아·유럽·미국 세션이 열리고 **겹칠 때** 거래가 몰려 변동성이 커지고, 세션 사이의 빈 시간대엔
// 호가가 얇아지고 봉이 잔잔해진다(주말은 기관·알고리즘이 쉬어 통째로 한산하다). 이게 없으면 차트를
// 하루 내내 들여다봐도 "지금이 활발한 시간인가"라는 감각이 안 생기고, 모든 봉이 같은 성격이다.
//
// ⚠⚠ **방향(bias)은 절대 넣지 않는다.** 시간대에 편향을 주면 그게 하루 단위로 누적돼 장기 안정성
// (§ npm run sim:bot)이 통째로 무너진다. 세션이 바꾸는 건 **변동성·거래량·사건 발생률(활성도)** 뿐이다.
// ⚠ 프로파일은 **평균이 정확히 1** 이 되도록 정규화한다(SESSION_MEAN / WEEKDAY_FACTOR) — 안 그러면
// 전체 변동성이 조용히 바뀌어 1분봉 폭·틱 표준편차 같은 이미 튜닝된 지표가 다 어긋난다.
// ⚠ 상태 컬럼이 아니라 **벽시계(now)에서 파생**되므로 D1 읽기·쓰기 증가가 0 이다.
const SESSIONS: readonly { at: number; width: number; w: number }[] = [
  { at: 3.0, width: 3.2, w: 0.85 },  // 아시아(도쿄·홍콩 오전)  UTC 03 = KST 12
  { at: 9.0, width: 3.0, w: 1.0 },   // 유럽 개장                UTC 09 = KST 18
  { at: 14.5, width: 3.4, w: 1.45 }, // 유럽·미국 겹침(하루의 정점) UTC 14:30 = KST 23:30
  { at: 19.0, width: 2.6, w: 0.7 },  // 미국 후장                UTC 19 = KST 04
];
const SESSION_FLOOR = 0.42; // 아무 세션도 안 열린 "죽은 시간"의 바닥 활성도

/** 정규화 전 활성도. ⚠ 시계는 **원형**이다 — 23시와 1시는 22시간이 아니라 2시간 차이다. */
function sessionRaw(hourUtc: number): number {
  let v = SESSION_FLOOR;
  for (const g of SESSIONS) {
    let d = Math.abs(hourUtc - g.at);
    if (d > 12) d = 24 - d;
    v += g.w * Math.exp(-(d * d) / (2 * g.width * g.width));
  }
  return v;
}
const SESSION_MEAN = (() => {
  let sum = 0;
  for (let i = 0; i < 240; i++) sum += sessionRaw(i / 10);
  return sum / 240;
})();
const WEEKEND_FACTOR = 0.8;
const WEEKDAY_FACTOR = (7 - 2 * WEEKEND_FACTOR) / 5; // 주 평균이 1 이 되도록 평일에 되돌려 얹는다

/** 이 시각의 시장 활성도(평균 1, 대략 0.35 ~ 1.9). ⚠ 2026-09-23 부터는 **관심도의 목표값에만** 들어간다
 * (§ 관심도) — 예전처럼 변동성·거래량에 직접 곱하면 관심도와 이중으로 걸린다. */
export function sessionActivity(now: number): number {
  const d = new Date(now);
  const dow = d.getUTCDay();
  const base = sessionRaw(d.getUTCHours() + d.getUTCMinutes() / 60) / SESSION_MEAN;
  return base * (dow === 0 || dow === 6 ? WEEKEND_FACTOR : WEEKDAY_FACTOR);
}

// ── 관심도(interest) — 시장 시간이 흐르는 속도(2026-09-23) ────────────────────────
// ⚠⚠ 여기까지의 모델은 **매 틱이 똑같이 붐볐다**("24시간 너무 활발하다" 제보). 세션 리듬이 있긴 했지만
// 배수가 0.7~1.4 라, 새벽이든 저녁이든 틱마다 체결 10여 건·호가 수십 줄이 바뀌고 봉 하나가 2~3%씩 움직였다.
// 실제 시장은 그렇지 않다 — 대부분의 시간은 **아무도 안 본다**: 체결이 몇 초에 한 건, 호가창은 그대로,
// 가격은 한두 틱 사이를 오간다. 그러다 거래량이 터지면(뉴스·돌파·대량 주문) 사람이 몰리고, 그 몇 분 동안
// 호가창이 요동치고 체결이 쏟아지고 큰 봉이 선다. 그리고 다시 식는다.
//
// 그래서 **관심도 I** 를 상태로 두고, 가격·국면·심리를 전부 "business time" h 로 진행시킨다:
//     h = (이 틱이 덮는 벽시계 초 / TICK_REF_SEC) × I
// I 가 낮으면 h 가 작아 한 틱에 체결 0~1건, 가격·호가가 거의 멈춘다. 거래가 몰려 I 가 오르면 같은 1초에
// 몇 틱치 시장이 한꺼번에 흐른다(체결 폭주·호가 급변·큰 봉). 금융에서 말하는 subordination — 시장은
// 벽시계가 아니라 **거래 시계**로 움직인다(거래량과 변동성이 같이 뭉치는 이유가 이것이다).
//
// ⚠ 이 구조의 핵심 장점: 국면·추세·심리의 **business time 동역학은 예전 모델 그대로**라 이미 튜닝된 성질
// (추세효율·국면 점유율·되돌림·공포 게이지)이 보존되고, 관심도는 그걸 벽시계 위에 **펼치는 속도**만 바꾼다.
// 관심도가 국면에 따라 달라져도(패닉엔 heat↑) 장기 편향이 안 생기는 것도 그래서다 — 가격이 한 단위 움직일
// 때의 확률 법칙은 관심도와 무관하다.
//
// ⚠⚠ **틱 간격도 여기서 흡수한다**. 예전엔 모든 상수가 "틱당"이라 유저가 보고 있을 때(폴링 초당 1틱)가 안 볼
// 때(cron 분당 12틱)보다 시장이 **5배 빨리** 돌았다 — 같은 시장인데 켜놓으면 봉이 두 배 넘게 커졌다. 지금은
// 틱마다 "이 틱이 덮는 벽시계 초"(dtSec, 호출자가 last_run 에서 잰다)를 받으므로 틱 간격과 무관하게 **벽시계
// 기준으로 같은 시장**이 나온다(sim 의 1초/3초/5초 틱 대조로 확인).
//
// 관심도를 움직이는 것 — 전부 **벽시계**로 흐른다(관심은 사람이 식는 속도로 식는다):
//   · 목표값 = 기본 × 세션 리듬^γ × 화제성(hype, 며칠짜리 느린 성분) × 국면 heat × (1 + 공포·탐욕)
//     — 목표 쪽으로 로그 공간에서 INTEREST_TAU_SEC 로 되돌아가며 자연 요동이 얹힌다
//   · **뉴스** — 벽시계 기준 Poisson 도착, 관심도를 ×2~×15 로 튀긴다(일부는 방향을 싣는다: 호재/악재 대칭)
//   · **자기 흥분** — 돌파 추격·손절 연쇄·급등락·국면 전환 같은 "눈에 띄는 사건"이 관심을 끈다
//   · **유저 대량 체결** — 큰 시장가가 호가를 쓸고 가면 사람들이 쳐다본다(§ interestBumpOf)
const TICK_REF_SEC = 3; // business time 1단위 = 관심도 1 에서 3초(= 예전 sim 의 "분당 20틱" 가정)
const DT_MAX_SEC = 15; // 한 틱이 덮을 수 있는 벽시계 상한(오래 쉬었다 돈 틱이 몇 분치를 한 번에 먹지 않게)
const ELAPSED_MAX_MS = 120_000; // 한 실행(폴링·cron)이 따라잡는 벽시계 상한 — 봇이 몇 시간 멈췄다 돌아와도 2분치만
const POLL_CATCHUP_MAX_TICKS = 12; // 폴링이 오래 쉬었다 돌 때 나눠 도는 최대 틱 수(cron 버스트와 같은 값)
export const INTEREST_BASE = 0.14; // 세션·hype·heat 가 전부 1 일 때의 목표 관심도(평소엔 한산하다)
const INTEREST_SESSION_GAIN = 1.4; // 세션 리듬이 관심도에 실리는 지수(>1 이면 한산한 시간이 더 한산하다)
const INTEREST_TAU_SEC = 300; // 급등한 관심이 목표로 식는 시정수(반감기 ≈ 3.5분)
const INTEREST_SD = 0.45; // 목표 주변 자연 요동(로그, 정상분포 표준편차)
const INTEREST_FEAR = 0.8; // 고점 대비 낙폭이 끄는 관심(공포는 사람을 부른다)
const INTEREST_GREED = 0.45; // 저점 대비 상승폭이 끄는 관심(FOMO)
export const INTEREST_MIN = 0.03;
export const INTEREST_MAX = 10;
const CALM_HEAT_FLOOR = 0.55; // 관망이 아주 길어졌을 때 calm heat 에 곱해지는 하한(오래 조용하면 더 잊힌다)
const HYPE_TAU_SEC = 6 * 3600; // 화제성의 시정수 — 어떤 날은 하루 종일 붐비고 어떤 날은 종일 한산하다
const HYPE_SD = 0.4;
const NEWS_PER_HOUR = 0.3; // 뉴스(거래량 급증) 도착률 — 세션·화제성에 비례
const NEWS_MIN = Math.LN2; // 뉴스 한 번이 관심도를 최소 ×2
const NEWS_SCALE = 0.7; // 그 위로 지수분포 꼬리(평균 ×4, 5% 확률로 ×15 이상)
const NEWS_DIR_CHANCE = 0.6; // 방향(호재/악재)을 싣는 뉴스의 비율 — 방향은 50:50(장기 편향 0)
// 방향 뉴스는 그 자리에서 가격을 한 번 옮긴다(× 뉴스 크기 ÷ ln2, 부호 반반). ⚠ 2026-10-28 전엔 drift 에 킥을 꽂아
// 뉴스 뒤 몇 분간 같은 방향이 이어졌다 — 뉴스를 본 사람이 따라 타면 이기는 구조였다. 지금은 반영이 즉시 끝난다.
const NEWS_JUMP = 0.002;
const NEWS_MOOD = 0.3; // 방향 뉴스가 군중 심리에 주는 충격
// ⚠ 뉴스 → 화제성 → (뉴스 도착률) 은 되먹임 고리다. 도착률을 화제성에 **√** 로만 걸고 남기는 몫을 작게 둬야
// 화제성이 상한에 붙지 않는다(첫 구현에서 도착률 ∝ 화제성, 몫 0.15 로 하루 뉴스 53회·화제성 상한 고착).
// 사건(돌파·급락)은 화제성에 아무것도 남기지 않는다 — 같은 이유로 관심도→사건→화제성 고리가 닫힌다.
const HYPE_FROM_NEWS = 0.03; // 뉴스가 화제성(느린 성분)에 남기는 몫
const EVENT_BUZZ = 0.5; // 돌파 추격·손절 연쇄가 관심도에 얹는 충격(로그)
const JUMP_BUZZ = 0.6; // 급락·급등 점프
const FAT_TAIL_BUZZ = 0.1; // 팻테일 틱(평소의 2~4배 움직임)
/** 사건 충격의 포화 기준 — 관심도가 이 값일 때 충격이 절반으로 준다(§ nextMarketState buzzEff). */
const BUZZ_SAT = 0.5;

/** 유저 체결이 관심도를 얼마나 끌어올리나(배수). 봇 평균 체결의 몇 배짜리 주문인가의 √ 에 비례한다 —
 * 5천 개짜리는 ×1.2, 10만 개는 ×2, 100만 개는 ×4. 기준가를 옮기는 문장(§ USER_IMPACT_SQL)이
 * 이 값을 곱한다(**문장·행 증가 0** — 같은 행 UPDATE 에 컬럼 하나가 붙을 뿐이다). */
const INTEREST_TRADE_GAIN = 0.14;
function interestBumpOf(size: number): number {
  return 1 + INTEREST_TRADE_GAIN * Math.sqrt(Math.max(0, size) / BOT_TRADE_MEAN);
}
// ── 유저 체결이 가격을 옮기는 폭(2027-01-01) ────────────────────────────────────
// ⚠⚠ 기준가는 그 주문의 평균 체결가 쪽으로 움직이되 **두 상한** 중 작은 쪽까지만 간다. 바꿨으면 `npm run sim:impact`.
//   ① 수량 비례(`IMPACT_PER_COIN`) — 예전엔 수량과 무관하게 평균 체결가까지 갔다. 0.001개 매수도 스프레드 절반(~0.1%)을 밀어서, 초당
//      5번 30초면 수수료 0.00007 USDT 로 +1.2% 였다(로컬 재현) — 큰 포지션을 든 사람이 공짜로 가격을 미는 길이다.
//   ② 그 계정이 쌓은 물량 전체(`heldImpact`) — 나눠 넣어도 합친 크기만큼만 움직인다. 주문마다 따로 밀면 1.2만 개씩 20번 사고 한 번에
//      닫기만 해도 물량의 1.4%(지정가 하나로 닫으면 2.1%)가 남았다: 들어갈 때 20번 민 가격을 나올 땐 한 번만 되돌리기 때문이다.
// ②가 **로그**인 이유: 걸어 둔 지정가는 크기와 무관하게 그 가격에 다 체결된다. 그래서 "쌓은 뒤의 기준가 − 평균 진입가"가 곧 이익이고,
// 이게 얼마를 쌓든 `IMPACT_DEPTH` 를 못 넘는 가장 큰 함수가 로그다. 그 0.15% 는 스프레드·역선택으로 사라진다 — 봇 스프레드를 좁히면 같이 줄일 것.
// 봇이 와서 먹은 지정가(aggressor 'bot')와 강제청산은 가격을 안 옮긴다 — 걸어 둔 1개짜리 매도로 가격을 끌어올리는 길이 된다.
// ⚠ 남은 구멍: 계정 둘(하나가 시장가로 밀고 지정가로 빠지고, 다른 하나가 큰 포지션을 지정가 하나로 턴다). 큰 지정가가 한 번에 다 체결되는 한 못 막는다.
const IMPACT_PER_COIN = 5e-7; // 1만 개 = 0.5%(큰 주문은 대개 평균 체결가가 먼저 닿는다)
const IMPACT_DEPTH = 0.0015;
const IMPACT_UNIT = 100; // 이 수량부터 로그가 휜다
/** 순보유(롱 +, 숏 −)를 한 계정이 시장가로 쌓았을 때 가격이 밀려 있을 수 있는 최대 폭. */
const heldImpact = (net: number): number => Math.sign(net) * IMPACT_DEPTH * Math.log1p(Math.abs(net) / IMPACT_UNIT);
const netOf = (held: PositionRow[]): number => held.reduce((a, p) => a + (p.side === 'long' ? p.size : -p.size), 0);
/** 유저 체결 하나가 가격을 옮기는 비율(매수 +, 매도 −). dir = 매수 1 / 매도 −1, net = 체결 전 이 계정의 순보유. 걸려 있다 봇에게 먹힌
 * 지정가(aggressor 'bot')는 0 이다 — 유저가 민 게 아니다. */
export function userImpact(ref: number, avgPrice: number, dir: number, qty: number, net: number, aggressor: Aggressor = 'user'): number {
  if (aggressor === 'bot') return 0;
  const paid = Math.max(0, dir * (avgPrice / ref - 1));
  const own = Math.max(0, dir * (heldImpact(net + dir * qty) - heldImpact(net)));
  return dir * Math.min(paid, qty * IMPACT_PER_COIN, own);
}

/** 가격 칸 셋의 이동 — 읽은 값(0)과 쓸 값. 기준가만 4자리로 반올림하고 공정가엔 비율 그대로 남긴다. */
interface PriceRow {
  ref_price: number;
  fair: number;
  anchor: number;
}
interface PriceMove {
  ref0: number;
  ref: number;
  fair0: number;
  fair: number;
  anchor: number | null;
}
function moveBy(st: PriceRow, ratio: number): PriceMove {
  const fair = st.fair > 0 ? st.fair : st.ref_price;
  const anchor = st.anchor > 0 ? st.anchor : st.ref_price;
  return {
    ref0: st.ref_price,
    ref: ratio === 0 ? st.ref_price : roundOx(st.ref_price * (1 + ratio)),
    fair0: st.fair,
    fair: fair * (1 + ratio),
    anchor: ratio === 0 ? null : anchor + st.ref_price * ratio * ANCHOR_TRADE_PULL,
  };
}
/** 유저 체결이 시장에 남기는 것 — 기준가(ref_price)·공정가(fair)·적정가(anchor)·관심도를 **한 문장(행 1)** 으로. 모든 유저 체결이 이걸 쓴다.
 * · 공정가도 **같은 비율로** 옮긴다(2026-10-28, § toBotState). 시장충격은 공정가에도 남아야 하고(안 그러면 다음 봇 틱이 충격을
 *   지운다), 벽이 가두는 동안 벌어진 공정가와의 차이는 보존돼야 한다(안 그러면 작은 시장가 한 번으로 그 차이를 지워 벽 체결의 역선택을
 *   피할 수 있다). ⚠ SQLite 의 SET 우변은 전부 **갱신 전** 값으로 계산된다 — fair 식의 `ref_price` 는 옛 기준가다.
 * · ⚠ 읽은 뒤 다른 체결·봇 틱이 끼었으면(fair 가 다르면) 비율을 곱하지 않고 **새 기준가에 맞춘다** — 같은 호가를 보고 동시에 보낸 주문
 *   여러 개가 각자 밀어 합쳐지면 안 된다. 반올림에 묻히는 작은 이동(?1 = ?2)은 그때 그냥 버린다(끼어든 봇 틱을 되돌리지 않게).
 * · ⚠⚠ **상폐가 예약된 코인은 가격 셋을 그대로 둔다**(2027-01-01, § _coins.ts) — 정산 시각이 공개돼 있어서, 그 직전에 크게 사서 정산가를
 *   끌어올린 뒤 정산으로 전량을 충격 없이 빠져나오는 길을 막는다. 체결 자체(호가 소비·테이프·캔들)는 평소와 같고 가격은 봇만 움직인다.
 * · UPSERT 가 아니라 UPDATE 다 — 행이 없으면 지워진 코인이다(되살리면 상폐한 코인이 다시 상장된다).
 * `move` null = 가격은 그대로(관심도만). */
const USER_IMPACT_SQL = `UPDATE spot_bot_state SET
    ref_price = CASE WHEN delist_at IS NULL AND ?1 <> ?2 THEN ?1 ELSE ref_price END,
    fair = CASE WHEN delist_at IS NOT NULL THEN fair
      WHEN fair = ?4 THEN ?3
      WHEN ?1 = ?2 THEN fair
      WHEN fair > 0 AND ref_price > 0 THEN fair * ?1 / ref_price
      ELSE ?1 END,
    anchor = CASE WHEN delist_at IS NULL THEN COALESCE(?5, anchor) ELSE anchor END,
    interest = MIN(${INTEREST_MAX}, MAX(interest, ${INTEREST_MIN}) * ?6)
  WHERE id = ?7`;
const userImpactStmt = (env: Env, pair: string, move: PriceMove | null, size: number): D1PreparedStatement =>
  env.DB.prepare(USER_IMPACT_SQL).bind(move?.ref ?? 0, move?.ref0 ?? 0, move?.fair ?? 0, move?.fair0 ?? -1, move?.anchor ?? null, interestBumpOf(size), pair);

// ── 진폭(MOVE_SCALE) ─────────────────────────────────────────────────────────
// ⚠⚠ 예전 모델은 business time 1단위당 움직임 자체가 너무 컸다 — 틱 표준편차 0.27%, 1분봉 2.9%, 7일 범위가
// 20배(0.29~6.6)였고 prod 에선 한 시간에 30~100%씩 움직였다(EW 3일 새 35→302→3.2). 관심도로 속도를 늦추는
// 것만으로는 부족해서, **가격 단위를 가진 모든 상수**(bias·노이즈·킥·마찰·과열 문턱·게이지·영향권)에 이 값을
// 곱한다. 무차원 상수(지속계수·전이 확률·수명)는 그대로라 **모양은 예전과 똑같고 크기만 줄어든다** —
// 추세효율·국면 점유율·되돌림 몫이 보존되는 이유다.
// ⚠ 곱하는 방식이 셋이다(스케일 불변성을 지키려면 차원대로 곱해야 한다):
//   · 가격 이동·거리(bias, 노이즈, 킥, 게이지, 문턱, 영향권) → × MOVE_SCALE
//   · 가격 거리에 곱해지는 심리 계수(45×drift, 1.6×stretch) → ÷ MOVE_SCALE
//   · 3차 되돌림 계수(거리³) → ÷ MOVE_SCALE²
export const MOVE_SCALE = 0.2;
// ⚠ 2026-09-23~10-27 엔 국면 bias 의 상승 편향을 지우는 `DRIFT_TRIM` 이 여기 있었다(sim 로그드리프트를 0 에 맞추는 상수).
// 지금은 기대수익률이 구조적으로 0 이라(§ 마팅게일 문단) 맞출 편향 자체가 없다 — 대신 로그 가격은 단위당 −½·분산 만큼
// 내려간다(산술 마팅게일의 성질, 하루 ~0.5%). 유저 손익은 가격에 선형이라 이게 공정한 쪽이다.
/** business time 1단위당 거래량 정규화 — 틱당 거래량이 예전 한 틱(관심도 1)과 같게 맞춘다(§ sim "단위당 거래량"). */
const FLOW_NORM = 0.823;

// ── 관망 → 수축 → 확장(coil) ────────────────────────────────────────────────
// 사람 시장은 조용할 때 **점점 더** 조용해진다(관망세가 길어지면 아무도 먼저 움직이지 않는다). 그리고
// 그렇게 눌린 에너지는 국면이 바뀌는 순간 터진다 — 차트에서 "삼각수렴 후 급등/급락"으로 읽히는 바로 그 패턴이다.
// 예전엔 calm 이 60틱이든 600틱이든 성격이 똑같아서, 조용한 구간은 그냥 심심한 구간이었고 그 끝에 아무 사건도 없었다.
// ⚠⚠ 2026-10-28: 터지는 건 **변동성**이다(방향은 반반). 예전엔 새 국면 방향으로 drift 킥을 꽂아 "코일이 풀리는 쪽으로
// 따라 타면" 이겼다 — 수렴 뒤 확장은 실제 시장에서도 방향을 알려주지 않는다.
// ⚠ 새 상태가 필요 없다 — `regimeTicks`(국면 나이)가 이미 있다.
const COIL_MIN = 0.45; // calm 이 아주 길어졌을 때의 변동성 배수 하한
const COIL_HALF = 260; // 이 틱수만큼 지나면 수축이 절반쯤 진행된다
const COIL_BURST = 0.8; // 코일이 풀릴 때 변동성에 곱해지는 몫(꽉 눌린 코일이면 ×1.8 — vol AR 로 서서히 식는다)
const COIL_FULL_TICKS = 500; // 폭발이 최대가 되는 코일 길이

// ── 저항·지지 — 사람은 "직전 고점/저점"을 기준으로 행동한다 ─────────────────
// ⚠ peak/trough 는 지금까지 **게이지(탐욕·공포)와 사건 방아쇠**로만 쓰였다. 그래서 가격이 직전 고점에
// 다가가도 아무 일이 없었고, 지나가도 아무 일이 없었다 — 사람이 차트에서 제일 많이 하는 행동(전 고점에서
// 팔고, 전 저점에서 사고, 뚫리면 따라가기)이 통째로 빠져 있었던 것이다.
// ⚠⚠ 2026-10-28: 레벨은 **가격을 밀지 않고 변동성을 죽인다**(머뭇거림). 예전엔 전 고점 아래에서 매도 압력·전 저점 위에서
// 매수 압력을 걸어 "전 저점 근처에서 사면" 이겼다(되돌림 엣지). 지금은 영향권 안에서 움직임이 작아져 가격이 그 근처에
// 오래 머물고(차트엔 지지·저항으로 보인다), 어느 쪽으로 빠질지는 반반이다. 극값 바로 앞(LEVEL_DEAD)은 예전처럼 무저항이다.
const LEVEL_ZONE = 0.022; // 극값에서 이 비율 안쪽이 그 레벨의 영향권
const LEVEL_DEAD = 0.0012; // 극값 바로 앞의 무저항 구간(돌파 직전)
const LEVEL_DAMP = 0.35; // 영향권 한가운데에서 변동성이 줄어드는 몫(머뭇거림)

// ── 추세 · 되돌림 파라미터 ────────────────────────────────────────────
// ⚠⚠ 2026-10-28: **가격엔 추세도 되돌림도 없다**(§ 마팅게일 문단). 예전 이 자리의 REVERT_LIN/REVERT_CUBE(적정가 대비
// 되돌림)·DRIFT_PERSIST/DRIFT_NOISE(모멘텀 AR(1))가 곧 엣지였다 — sim:edge 실측 10초 모멘텀 IC 0.58, 20분 이평 괴리 역추종
// 15분 뒤 +51bp. 지난 재설계들("사팔사팔" 2026-08-26, "EMA 뚫고 되돌아옴" 2026-09-10)은 둘 사이의 비율만 옮겼을 뿐 둘 다
// 남아 있었다. 지금 가격 = 공정가 × (1 + 부호 대칭 충격) 이고, 아래 상수들은 "군중이 보는 것"만 만든다.
const ANCHOR_FOLLOW = 0.01; // 적정가(군중이 생각하는 "원래 가격")가 현재가를 따라가는 속도 — 심리(과열 판정)에만 쓴다
// 단위당 기본 충격(× MOVE_SCALE × 실효 변동성 × 국면 배수). ⚠ 예전 값(0.00052)은 추세가 변동의 대부분을 만들던 시절의
// "곁가지 노이즈"였다 — 추세를 걷어낸 만큼 이 값이 시장의 움직임 전부를 맡는다(1분·1시간·하루 폭을 예전과 비슷하게 맞춘 값).
const TICK_NOISE = 0.002;
// ⚠ 붐빌수록 한 단위가 더 크게 움직인다(단위당 sd × (관심도 ÷ 기준)^이 지수). 예전엔 추세가 붐비는 구간에서 시간의 제곱으로
// 쌓여 "한산할 땐 거의 안 움직이다 몰리면 급변"이 됐는데, 추세를 걷어내면 그 대비가 관심도 하나(분산 ∝ 관심도)로는 모자란다
// — 한산한 1분봉이 두 배로 커지고 시간봉은 절반이 된다. 분산이 관심도^(1+2×지수) 로 반응하게 해 대비를 되살린다. 방향과는
// 무관하다(크기만). 관심도는 벽시계 상태라 틱 간격(폴링 1초·cron 5초)과도 무관하다.
const VOL_INTEREST_GAIN = 0.3;
const VOL_INTEREST_REF = 0.3;
// 그 배수의 상한 — 과열(관심도 2+)에서 1분봉이 몇 %씩 튀지 않게(상한이 없으면 사건→관심→변동성이 서로를 키운다).
const VOL_INTEREST_CAP = 1.7;
// 군중이 체감하는 추세(`drift` 칸) — 실현 수익률의 지수평균(반감기 ≈ 11단위). 심리·국면 전이만 이 값을 본다.
const TREND_PERSIST = 0.94;
// 체감 추세가 무드를 미는 세기(÷ MOVE_SCALE). 예전 45 는 국면 bias 가 drift 를 크게 밀던 시절 값이다.
const TREND_MOOD = 45;
// 거래량 반응의 기준 폭 — 이번 틱 움직임이 노이즈 단위(TICK_NOISE)의 몇 배면 거래량이 1배 더 붙나.
const VOLUME_MOVE_UNIT = 1.35;
/** 변동성 충격 e^(0.45g) 의 평균(= e^(0.45²/2)) — business time 식에서 평균과 요동을 나눠 적는 데 쓴다. */
const VOL_SHOCK_MEAN = Math.exp((0.45 * 0.45) / 2);
/** 한산할 때 스프레드가 벌어지는 정도 — 관심도 0 이면 ×(1+이 값). 경쟁하는 마켓메이커가 적다. */
const QUIET_SPREAD = 0.15;
/** 호가 교체 속도의 하한(business time 환산) — 관심도가 바닥이어도 호가는 가끔 넣고 뺀다. 관심도 0.3 수준에 해당. */
const BOOK_PACE_FLOOR = 0.3;

// ── 탐욕/공포 게이지 · 기억 파라미터 ──────────────────────────────────
// 최근 고점/저점은 "완전히 잊히지 않되 영원히 남지도 않게" 지수적으로 현재가 쪽으로 흘러내린다.
// 반감기 ≈ 870틱(틱은 접속 중 ~60/분, 유휴 시 12/분이라 실시간으로 15분~1시간).
const EXTREME_DECAY = 0.005;
// 고점 대비 이만큼 빠지면 공포 게이지가 100%(반대로 저점 대비 이만큼 오르면 탐욕 100%).
// ⚠ 국면이 길어져 한 파도의 진폭이 커졌으므로 게이지 만점 기준도 6%→10%→14%→**22%** 로 넓혔다. 좁게 두면
// 게이지가 늘 1 에 붙어(포화) 전이 확률·변동성·거래량이 전부 최대치로 걸리고, 그러면 panic 점유율이
// 폭증해 시장이 한쪽으로 굳는다(2026-08-12 튜닝에서 실제로 겪었다 — 목표는 평균 0.3 안팎).
// ⚠⚠ **이 값은 되돌림 세기와 짝이다**(2026-09-10). 게이지는 "한 파도가 이 정도면 100%"라는 자로,
// 스윙 크기가 바뀌면 같이 움직여야 한다. 되돌림을 풀어 파도가 커졌을 때 0.18 을 그대로 두니 평균 공포가
// 0.30→0.36 으로 올라 변동성·거래량·투매가 통째로 부풀었다(1분봉 2.72%→3.07%, 투매 52→72회/7일).
// 0.22 로 넓히니 **되돌림만 줄고 나머지 지표는 개편 전으로 복귀**했다(1분봉 2.82%, 틱sd 0.274%).
// 즉 REVERT_* 를 손볼 때는 이 값도 같이 재보정할 것. ⚠ 2026-10-28 부터 되돌림은 없다 — 지금은 노이즈 크기(TICK_NOISE 등)가
// 파도를 정한다. 그걸 바꿨으면 평균 공포(sim:bot, ~0.2)를 다시 볼 것.
// ⚠ 가격 거리라 MOVE_SCALE 을 곱한다(2026-09-23) — 파도가 작아진 만큼 자도 작아져야 게이지 분포가 그대로다.
export const GAUGE_FULL = 0.22 * MOVE_SCALE;
// 무드의 군집(herding) — sentiment 가 자기 자신을 키우되 s(1-s²) 라 극단(±1)에선 0 이 되어 발산하지
// 않는다. 실효 지속계수는 최대 0.93+0.05 = 0.98 (< 1) 이라 수학적으로도 폭주가 불가능하다.
// ⚠ 지속계수를 0.90→0.93 으로 올렸다 — 무드가 국면보다 짧게 살면 국면이 길어져도 "다들 사는 중"이
//   중간에 식어버려 확신(conviction) 배수가 안 붙는다.
const MOOD_PERSIST = 0.91;
const HERD_GAIN = 0.05;
// 신고점 돌파 추격(FOMO)과 지지 붕괴 손절 연쇄 — **연쇄 쪽이 더 자주 터진다**(공포가 탐욕보다 빠르다). 둘 다 "그 방향으로
// 이미 쏠려 있을 때만" 발동해서, 평상시엔 아무 일도 일어나지 않는다.
// ⚠⚠ 2026-10-28: 사건은 **방향 킥이 아니라 변동성·관심도 폭발**이다. 예전엔 돌파 방향으로 drift 에 킥을 꽂아(총 이동 ≈ 17배)
// "뚫리면 따라 타기"가 이겼다. 지금은 돌파하면 사람이 몰리고(buzz) 봉이 커지지만, 진짜 돌파인지 속임수인지는 반반이다.
// 발동률 = 돌파 거리(예전 진폭 기준) 1 당 hazard — 예전 모델의 1000단위당 빈도(추격 5.5 / 연쇄 6.8)에 맞춘 값이다.
const FOMO_RATE = 15;
const CASCADE_RATE = 22;
const EVENT_VOL = 1.3; // 사건이 변동성에 곱하는 배수(vol AR 로 서서히 식는다)
// 부호가 반반인 점프(급등·급락) — 단위당 발생률은 들뜬 정도(공포·탐욕)에 비례, 크기는 × MOVE_SCALE × 실효 변동성.
// ⚠ 예전엔 공포장엔 급락만·탐욕장엔 급등만 났다(공포 게이지를 보고 같은 방향으로 타면 이겼다).
const JUMP_RATE = 0.006;
const JUMP_MIN = 0.01;
const JUMP_RAND = 0.02;

// 라운드넘버 — 심리적 가격대(틱 개수 — 절대값이면 가격대가 바뀔 때 무의미해진다). ⚠ 굵은 격자가 더 강하고 더 넓다 —
// 1.00 은 1.003 보다 훨씬 중요한 자리다. ⚠ 2026-10-28: 끌어당기지 않고 그 근처에서 **변동성을 죽인다**(§ LEVEL_DAMP 와 같은 이유).
const ROUND_MAGNETS: readonly { ticks: number; damp: number; zone: number }[] = [
  { ticks: 500, damp: 0.3, zone: 0.006 }, // 1.00 / 1.05 — 큰 심리 가격
  { ticks: 50, damp: 0.2, zone: 0.0035 }, // 1.000 / 1.005
];

/** 한 주문에서 특정 봇이 상대편(maker)으로 잡은 체결의 합계 — 수수료(명목금액)와 재고(수량) 양쪽에 쓴다. */
interface BotFill {
  notional: number; // Σ 체결가×수량 — 수수료 산정 + 현금(USDT) 정산
  size: number; // Σ 체결 수량 — 재고(OX) 정산
}

/** walking 루프의 청크 하나를 봇별 합계에 누적(체결 1건마다 부기하면 원장·문장이 청크 수만큼 불어난다). */
function addBotFill(fills: Map<string, BotFill>, botId: string, notional: number, size: number): void {
  const cur = fills.get(botId) ?? { notional: 0, size: 0 };
  fills.set(botId, { notional: cur.notional + notional, size: cur.size + size });
}

/** 봇 계정들의 누적 거래대금(수수료 요율용) — 체결 준비 batch 에 같이 실어 읽는다(§ botFillStmts knownVol). */
const BOT_VOL_SQL = `SELECT id, total_volume FROM users WHERE id IN (${BOT_USER_IDS.map(() => '?').join(',')})`;
const botVolMap = (rows: unknown[]) =>
  new Map((rows as { id: string; total_volume: number | null }[]).map((r) => [r.id, r.total_volume ?? 0]));

/**
 * 봇 체결의 부기 — (1) 수수료 원장 + (2) 재고/현금 정산. 합성 체결(봇끼리)이든 유저 상대 체결이든.
 *
 * **수수료**: 시장 물량의 대부분이 봇에서 나오는데 봇만 면제하면 원장이 실제 거래량과 동떨어진다.
 * 요율은 유저와 똑같이 누적 거래대금에서 파생(vipOf)하므로 봇도 거래가 쌓일수록 등급이 오른다(특혜 없음).
 *
 * **재고/현금**(`botSide` = 이 체결에서 봇이 산 쪽인지 판 쪽인지):
 *   - 봇이 매도(sell) → USDT +명목금액, OX −수량   /  봇이 매수(buy) → USDT −명목금액, OX +수량
 *   - `null` 은 봇↔봇 합성 체결(양쪽이 같은 봇이라 재고·현금이 서로 상계) → 수수료만 기록.
 * ⚠ 예전엔 이 정산을 아예 안 해서 `users.balance`/`ox_balance` 가 구조 개편(2026-07-18) 시점 값에
 * **영구히 얼어붙어 있었다** — 봇이 아무리 사고팔아도 숫자가 그대로라 "봇 재고"라는 개념 자체가 없었다.
 * ⚠ **잔고 가드는 절대 붙이지 않는다**(조건부 UPDATE 아님) — 봇은 설계상 무한 유동성 공급자라
 * 현금/재고가 음수로 내려가도 체결은 계속돼야 한다. 가드를 붙이는 순간 유저 체결이 호가창 물량이
 * 아니라 봇 잔고 바닥에서 끊기고, 봇 호가 에스크로를 되살리는 꼴이라 틱마다 왕복이 폭증한다.
 * 음수는 정상이다 — 봇 재고는 "유저 전체 순포지션의 거울"이라 유저가 순매수면 봇 OX 가 마이너스로 간다.
 *
 * 여러 봇이 섞인 체결은 봇별로 모아 한 번에 처리한다(read 1회 + 봇당 2~3문장, 호출부 batch 에 얹힘).
 */
async function botFillStmts(
  env: Env,
  pair: string,
  fills: Map<string, BotFill>,
  botSide: 'buy' | 'sell' | null,
  now: number,
  /** 호출자가 이미 읽은 봇 누적 거래대금(§ BOT_VOL_SQL — 체결 준비 batch 에 같이 실어 읽는다). 있으면 다시 안 읽는다. */
  knownVol?: Map<string, number>,
): Promise<D1PreparedStatement[]> {
  const ids = [...fills.keys()].filter((id) => (fills.get(id)?.notional ?? 0) > EPS);
  if (ids.length === 0) return [];
  const volById =
    knownVol && ids.every((id) => knownVol.has(id))
      ? knownVol
      : new Map(
          (
            await env.DB.prepare(`SELECT id, total_volume FROM users WHERE id IN (${ids.map(() => '?').join(',')})`)
              .bind(...ids)
              .all<{ id: string; total_volume: number }>()
          ).results.map((r) => [r.id, r.total_volume ?? 0]),
        );
  const out: D1PreparedStatement[] = [];
  for (const id of ids) {
    const { notional, size } = fills.get(id)!;
    const rate = vipOf(volById.get(id) ?? 0).rate;
    const fee = notional * rate;
    // ⚠ 봇은 `fee_ledger` 에 행을 남기지 않는다(유저 체결은 그대로 남긴다) — 봇은 분당 12틱 이상 영구히
    // 돌아서 하루 2.9만 행씩 원장을 채우는데, 정작 그 행을 읽는 곳이 없다: 랭킹의 "거래소 수수료 수익"은
    // `users.total_fees` 를 집계하고(leaderboard.ts — 원장은 행이 너무 많아 5초 폴링으로 못 스캔한다)
    // 원장은 "유저별·심볼별 분해"용이라 봇 몫은 어차피 분해할 대상이 아니다. 총액은 아래 카운터에
    // 그대로 누적되므로 화면 숫자는 1원도 안 바뀐다.
    // 카운터(거래대금·수수료)와 재고/현금을 **한 문장으로 합친다** — 예전엔 (카운터 UPDATE + 원장 INSERT
    // + 현금/재고 UPDATE) 3문장이었다. 봇 행 하나를 두 번 UPDATE 할 이유가 없다.
    if (botSide) {
      const cash = (botSide === 'buy' ? -notional : notional) - fee; // 수수료는 사든 팔든 낸다
      const inv = botSide === 'buy' ? size : -size;
      out.push(
        env.DB.prepare(
          'UPDATE users SET total_volume = total_volume + ?, total_fees = total_fees + ?, balance = balance + ? WHERE id = ?',
        ).bind(notional, fee, cash, id),
      );
      // ⚠ 재고는 `users.ox_balance` 단일 컬럼이 아니라 **페어별 행**이다(2026-07-31) — 가상 코인이 둘
      // 이상이면 한 컬럼에 섞여 "어느 코인 재고인지" 구분이 사라진다(그러면 코인별 순포지션 거울이라는
      // 이 값의 유일한 의미가 없어진다). 잔고 가드는 여전히 붙이지 않는다 — 봇은 무한 유동성 공급자라
      // 재고가 음수로 내려가도 체결이 계속돼야 한다(유저가 순매수면 봇 재고는 자연히 마이너스다).
      out.push(
        env.DB.prepare(
          'INSERT INTO bot_inventory (pair, user_id, qty) VALUES (?,?,?) ON CONFLICT(pair, user_id) DO UPDATE SET qty = bot_inventory.qty + excluded.qty',
        ).bind(pair, id, inv),
      );
    } else {
      // 봇↔봇 합성 체결 — 재고·현금은 같은 계정 안에서 상계되므로 카운터만 움직인다.
      out.push(
        env.DB.prepare('UPDATE users SET total_volume = total_volume + ?, total_fees = total_fees + ? WHERE id = ?').bind(
          notional,
          fee,
          id,
        ),
      );
    }
  }
  return out;
}

// ── 사람처럼 "떨어지는" 호가 가격·수량(price clustering) ──────────────────────
// ⚠ 예전엔 호가를 전부 `ref * (1 ± spread)` 로만 찍어서 1.4067 / 1.4074 / 1.4081 처럼 어중간한 값이
// 기계적으로 균일한 간격으로 늘어섰다 — 실제 호가창은 절대 그렇게 안 생겼다. 사람은 1.4000 / 1.4050
// 같은 **딱 떨어지는 가격**에 주문을 몰아 걸고, 그런 라운드 가격일수록 물량이 훨씬 크다(심리적 지지·
// 저항 "벽"). 수량도 4,712.3856 이 아니라 1,000 / 5,000 처럼 떨어지는 숫자를 넣는다.
// 격자가 굵을수록(=더 라운드한 가격) 그 자리에 붙는 물량 배수(sizeMult)가 크다.
//
// ⚠ 격자 간격은 **틱 개수**로 적는다(절대값 금지) — 틱이 유효숫자 4자리라 가격대마다 10배씩 달라지고,
// 0.05 같은 절대값은 가격이 1 근처일 때만 "라운드 가격"이다(0.002 대에선 격자가 가격의 25배).
const PRICE_GRIDS: readonly { ticks: number; sizeMult: number; pull: number }[] = [
  { ticks: 50, sizeMult: 7.0, pull: 0.95 }, // 1.400 / 1.450 — 대형 심리 가격, 두꺼운 벽
  { ticks: 10, sizeMult: 3.4, pull: 0.85 }, // 1.410 / 1.420
  { ticks: 5, sizeMult: 1.9, pull: 0.65 }, // 1.405
];

/** 가격(격자 인덱스)에 묶인 결정론적 0~1 난수 — **같은 가격이면 언제나 같은 값**이다(xorshift 해시).
 * ⚠⚠ 여기서 `Math.random()` 을 쓰면 안 된다: 라운드 가격의 벽이 매 틱 주사위를 다시 굴려 **1초마다
 * 생겼다 사라진다**. 실제 시장의 1.4500 짜리 벽은 그 자리에 계속 있고, 그래서 사람이 "저 벽을 뚫으면
 * 간다"고 읽는다. 가격에서 파생하므로 상태 컬럼도 필요 없다(D1 비용 0). */
function priceHash(idx: number, salt: number): number {
  let h = (Math.imul(Math.round(idx), 2654435761) + Math.imul(salt, 40503)) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 2246822519) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 3266489917) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * 목표 호가를 사람이 좋아하는 라운드 가격으로 끌어당긴다.
 * ⚠ 매수는 내림(floor), 매도는 올림(ceil) — 항상 mid 에서 "멀어지는" 방향으로만 스냅되므로
 * 최우선매수 > 최우선매도로 역전될 수 없다(호가 역전 방지의 핵심).
 * depth(0=최우선호가 ~ 1=가장 깊은 레벨)가 클수록 굵은 격자까지 허용한다 — 최우선호가는 촘촘하게
 * 경쟁하고, 멀리 있는 주문일수록 라운드 가격에 뭉치는 실제 호가창의 모습.
 * ⚠ "그 격자에 붙을지"는 난수가 아니라 **가격 자체의 해시**로 정한다(§ priceHash) — 그래야 특정 가격이
 * 계속 벽이고 나머지는 계속 평범한 자리다(=사람이 기억하는 지지·저항). 대신 `depth` 는 문턱(tol)에만
 * 남긴다: 여기에도 depth 를 곱하면 같은 가격이 레벨에 따라 붙었다 말았다 해서 다시 깜빡인다.
 */
function humanQuotePrice(target: number, side: 'buy' | 'sell', depth: number): { price: number; sizeMult: number } {
  const tol = 0.0009 + depth * 0.0022; // 이만큼 넘게 끌려가야 하면 그 격자는 포기(사다리가 뭉개지지 않게)
  const tick = virtualTick(target);
  for (const g of PRICE_GRIDS) {
    const step = g.ticks * tick;
    // ⚠ price/step 을 그냥 floor/ceil 하면 정확히 격자 위에 있는 값이 한 칸 밀린다
    // (1.45/0.0001 = 14499.999999999998). 정수에서 1e-9 이내면 그 정수로 간주해 흡수한다.
    const ticks = target / step;
    const idx = side === 'buy' ? Math.floor(ticks + 1e-9) : Math.ceil(ticks - 1e-9);
    const snapped = idx * step;
    if (Math.abs(snapped - target) / target > tol) continue;
    if (priceHash(idx, g.ticks) > g.pull) continue;
    return { price: roundOx(snapped), sizeMult: g.sizeMult };
  }
  // 어느 격자에도 안 붙으면 원래 값(어중간한 가격도 섞여야 자연스럽다) — ⚠⚠ 단 **틱에도 바깥쪽으로** 맞춘다(2026-09-23).
  // 가장 가까운 틱으로 반올림(roundOx)하면 목표가 반 틱 안쪽일 때 mid 쪽으로 넘어간다: 공정가를 반올림하지 않게 되고
  // (§ BotState.ref) 스프레드를 좁힌 뒤, 가격 1.x(틱 0.1%)에서 새 매도호가가 공정가 **아래로** 반올림돼 살아남은
  // 매수호가와 겹쳤다(sim 하루 41회 호가 역전). 매수는 내림·매도는 올림이면 매수 < 공정가 < 매도가 구조적으로 보장된다.
  const t = virtualTick(target);
  const k = target / t;
  return { price: roundOx((side === 'buy' ? Math.floor(k + 1e-9) : Math.ceil(k - 1e-9)) * t), sizeMult: 1 };
}

/**
 * 유저가 걸어둔 "벽"을 한 틱에 얼마나 소비할지.
 *
 * ⚠ 예전엔 벽 크기와 무관하게 항상 2,000~10,000 이라, 100만주 벽이면 뚫는 데 수십 분이 걸리고 그동안
 * 가격이 벽에 붙어 굳어버렸다(기준가가 벽 안으로 클램프되므로). 실제 시장에서 큰 벽은 "저항"이지
 * "무한 방벽"이 아니다 — 방향성이 강하면 큰 물량이 들어와 갉아먹고, 가끔은 고래가 한 번에 쓸어간다.
 *
 * 그래서 **벽 크기에 비례하는 비율**로 먹되,
 *  - 국면 공격성(`REGIME_PARAMS.sizeMult`: calm 0.55 ~ panic 2.9)과 군중 심리 강도로 배수를 걸고,
 *  - 낮은 확률로 "고래 스윕"이 터져 벽의 35~90% 를 한 틱에 쓸어간다.
 * 작은 벽은 기존과 같은 절대량(2,000~10,000)이 하한이라 잔챙이는 예전처럼 바로 정리된다.
 */
const WALL_BITE_MIN = 0.05; // 한 틱에 먹는 벽의 최소 비율(공격성 배수 적용 전)
const WALL_BITE_RAND = 0.07;
const WALL_WHALE_CHANCE = 0.06;
function wallAbsorbSize(wallSize: number, regime: Regime, sentiment: number): number {
  if (!(wallSize > 0)) return humanSize(2000 + Math.random() * 8000);
  const aggression = REGIME_PARAMS[regime].sizeMult * (0.7 + Math.abs(sentiment));
  let pct = (WALL_BITE_MIN + Math.random() * WALL_BITE_RAND) * aggression;
  if (Math.random() < WALL_WHALE_CHANCE) pct = 0.35 + Math.random() * 0.55; // 고래가 한 번에 쓸어감
  const floor = 2000 + Math.random() * 8000; // 작은 벽은 예전처럼 통째로
  return humanSize(Math.min(wallSize, Math.max(floor, wallSize * pct)));
}

/**
 * 주문 수량 하나를 "사람이 넣은 것처럼" 다듬는다. ⚠ 예전엔 전부 1,000 / 5,000 처럼 딱 떨어지게 맞췄는데
 * 그러면 그것대로 기계 같다 — 실제 호가창은 여러 사람이 제각각 넣은 값이라 2,384 개 같은 어중간한 수량이
 * 대부분이고, 딱 떨어지는 수량은 가끔 섞일 뿐이다(가격과 달리 수량엔 라운드 넘버 심리가 약하다).
 * ⚠ 라운드로 만들 확률은 **계층마다 다르다**(2026-08-31) — 개미는 "100개/500개"처럼 손으로 딱 떨어지게
 * 넣고, 세력·알고리즘은 큰 물량을 잘게 쪼개 넣으므로(아이스버그) 어중간한 수량이 나온다. 격자도 값 크기를
 * 따라가야 한다(140 개를 5,000 격자로 반올림하면 개미 주문이 통째로 사라진다).
 */
function humanSize(raw: number, roundProb = 0.18): number {
  const v = Math.max(1, raw);
  if (Math.random() < roundProb) {
    const step =
      v >= 20000 ? 5000 : v >= 8000 ? 1000 : v >= 2000 ? 500 : v >= 800 ? 100 : v >= 200 ? 50 : v >= 80 ? 10 : 5;
    return Math.max(step, Math.round(v / step) * step);
  }
  return Math.round(v);
}

// ── 개미 · 세력 · 고래 — 주문 크기의 계층 분포(2026-08-31) ────────────────────
// ⚠ 예전엔 체결도 호가도 `uniform(1000, 8000)` / `uniform(2000, 10000)` 한 줄이라 **모든 수량이 네다섯
// 자리에 뭉쳐 있었다**("수량이 네 자리 아니면 다섯 자리로만 나온다 — 개미와 세력이 구분이 안 된다" 제보).
// 실제 거래소의 주문 크기는 균등분포가 아니라 **멱함수(로그 스케일에서 넓게 퍼진) 분포**다: 건수의 절반
// 이상은 개미가 만들고, 거래량의 대부분은 소수의 세력·고래가 만든다. 그래서 계층을 먼저 뽑고(가중치 w)
// 그 계층 안에서 **로그균등**으로 배수를 뽑는다 — 로그균등이라 같은 계층 안에서도 자릿수가 흩어진다.
//
// lo/hi 는 "평균 대비 배수"라 이 표는 가격대·국면과 무관하게 재사용된다(호출자가 평균만 정한다).
// ⚠ 합이 정확히 1 이어야 한다(마지막 계층으로 폴백하므로 넘치면 그쪽이 조용히 커진다).
const SIZE_TIERS: readonly { w: number; lo: number; hi: number; round: number }[] = [
  { w: 0.56, lo: 0.012, hi: 0.16, round: 0.55 }, // 개미 — 건수는 절반 이상이지만 거래량 몫은 2%
  { w: 0.3, lo: 0.16, hi: 1.3, round: 0.3 },     // 일반 개인
  { w: 0.115, lo: 1.3, hi: 10, round: 0.12 },    // 세력(기관·알고리즘) — 거래량의 3분의 1
  { w: 0.025, lo: 10, hi: 70, round: 0.06 },     // 고래 — 40건에 1건인데 거래량의 절반을 만든다
];
// 로그균등 U(lo,hi) 의 기댓값은 (hi-lo)/ln(hi/lo). 계층 가중 평균이 1 이 되도록 나눠 주면 호출자가 준
// `mean` 이 실제 평균과 일치한다 — 이 정규화가 있어야 분포를 손봐도 **캔들 거래량이 흔들리지 않는다**.
const SIZE_TIER_MEAN = SIZE_TIERS.reduce((sum, t) => sum + (t.w * (t.hi - t.lo)) / Math.log(t.hi / t.lo), 0);

/** 평균이 `mean` 인 주문 수량 하나(계층 혼합 + 계층별 라운드 넘버 심리). */
function orderSize(mean: number): number {
  const u = Math.random();
  let acc = 0;
  let tier = SIZE_TIERS[SIZE_TIERS.length - 1];
  for (const t of SIZE_TIERS) {
    acc += t.w;
    if (u < acc) {
      tier = t;
      break;
    }
  }
  const mult = tier.lo * Math.pow(tier.hi / tier.lo, Math.random()); // 계층 안에서 로그균등
  return humanSize((mean * mult) / SIZE_TIER_MEAN, tier.round);
}
// ⚠⚠ **기준선(1 USDT) tether 는 없앴다**(2026-09-23, "1 이상이면 무조건 하락, 1 이하면 무조건 상승" 제보).
// 예전엔 적정가(anchor)를 `BOT_BASE_PRICE=1` 로 끌어당기는 힘이 **로그 거리의 제곱**으로 걸려 있었는데,
// 유저 체결로 가격이 몇 배 뛰면 그 힘이 걷잡을 수 없이 커졌다 — prod EW 가 20.6 일 때 적정가에 걸린 하락
// 압력이 폴링 기준 **분당 1.9%** 였다(상한 1%/틱에 붙어 있었다). 시장 dynamics 가 아니라 상수 하나가 만드는
// 추세라, 가격이 1 위에 있으면 차트가 항상 우하향이었다. 실제 시장엔 "돌아가야 할 가격"이 없다.
// 이제 장기 안정성은 **편향이 없다는 것**(국면 bias 의 로그드리프트 ≈ 0, `npm run sim:bot`)으로 지키고,
// 가격 수준은 자유롭게 떠돈다(로그 랜덤워크). 남은 되돌림은 전부 **움직이는 적정가**(수 분짜리 EMA) 기준이라
// 특정 가격대를 편애하지 않는다(sim 의 "가격 수준 → 이후 수익률" 상관 ≈ 0 으로 확인).
// 0·Infinity 방지는 여전히 `VIRTUAL_PRICE_MIN/MAX` 클램프(1e-12~1e12)가 한다 — 시세 범위가 아니다.
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** 평균 λ 인 Poisson 난수 — 한 틱의 체결 건수. 관심도가 낮으면 0 이 흔하다(= 체결이 안 되는 초). */
function poisson(lambda: number): number {
  if (!(lambda > 0)) return 0;
  if (lambda > 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * gauss()));
  const L = Math.exp(-lambda);
  let k = 0;
  let p = Math.random();
  while (p > L) {
    k++;
    p *= Math.random();
  }
  return k;
}

/** 표준정규 난수(Box-Muller) — 균등분포보다 꼬리가 있어 가격 움직임이 자연스럽다. */
function gauss(): number {
  const u = Math.random() || 1e-9;
  const v = Math.random() || 1e-9;
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** 국면 전이 — 최소 지속시간을 지킨 뒤 심리/과열도에 따라 확률적으로 넘어간다.
 * 상승은 단계를 밟아 올라가지만(calm→rally→euphoria) 꼭대기에선 곧장 panic 으로 떨어질 수 있다.
 *
 * ⚠ 전이 확률은 고정 상수가 아니라 **탐욕/공포 게이지의 함수**다(2026-08-12). 예전엔 "rally 에서
 * 20% 확률로 pullback" 처럼 무드와 무관한 주사위라, 국면 이름만 심리였지 정작 전환 시점은 심리와
 * 아무 상관이 없었다(무섭지 않은데 공포장이 시작되고, 다들 탐욕적인데 조용히 식었다). 지금은
 *  - 무드가 쏠린 쪽 국면이 훨씬 잘 열리고(군중이 방향을 정한다),
 *  - 탐욕이 달아오를수록 rally→euphoria 가 쉬워지고(추격매수),
 *  - **euphoria 는 오래 끌수록·많이 벌어질수록 무너지기 쉽다**(버블 피로 — 고정 34% 였을 땐 꼭대기가
 *    얼마나 높든 붕괴 확률이 같아서 "고점일수록 위험하다"는 감각이 없었다),
 *  - 공포가 극단이고 낙폭이 깊을 때만 panic→capitulation(투매)이 열린다.
 *
 * ⚠⚠ **확률의 기준선이 국면마다 하나(`REGIME_PARAMS.exit`)로 모였다**(2026-08-26). 예전엔 분기마다
 * 0.13·0.26·0.34 같은 숫자가 흩어져 있어서 "이 국면이 평균 몇 틱 사는가"를 읽을 수 없었고, 그래서
 * 아무도 그게 10틱짜리라는 걸 눈치채지 못했다. 지금은 평균 수명이 대략 `minTicks + 1/exit` 로 바로
 * 읽히고, 심리 배수는 그 기준선에 곱해진다.
 *
 * ⚠⚠ **나이와 확률은 business time 이다**(2026-09-23, § 관심도). `h` 는 이 틱이 흘려보낸 시장 시간이라
 * 나이는 h 씩 늘고(소수), 확률은 "단위 시간당 확률 × h" 다. 예전엔 전이 기준선에 세션 활성도를 따로 곱했는데
 * 이제 그건 h 안에 들어 있다(세션 → 관심도 → h) — 둘 다 곱하면 이중으로 걸린다. */
function nextRegime(
  s: BotState,
  stretch: number,
  sentiment: number,
  fear: number, // 0(평온) ~ 1(극단적 공포) — 최근 고점 대비 낙폭
  greed: number, // 0 ~ 1 — 최근 저점 대비 상승폭
  h: number, // 이 틱의 business time — 관심도가 높을수록 같은 1초에 국면이 더 잘 바뀐다
): { regime: Regime; regimeTicks: number } {
  const P = REGIME_PARAMS[s.regime];
  const age = s.regimeTicks + h;
  if (age < P.minTicks) return { regime: s.regime, regimeTicks: age };
  // ⚠⚠ **경쟁 hazard** 로 적는다(2026-09-23). 각 분기의 값은 "business time 1단위당 발생률"이고, 이 틱에
  // 무슨 일이든 일어날 확률은 `1 − e^(−Σ율 × h)`, 어느 쪽인지는 율에 비례해 고른다. h ≤ 1 이면 예전의
  // "틱당 확률"과 사실상 같지만, 관심도가 치솟아 한 틱이 여러 단위를 덮을 때도(cron 5초 틱 × 과열) 확률이
  // 1 에서 잘리지 않는다 — 잘리면 수명이 긴 국면(광기)이 짧은 국면(패닉)보다 덜 끊겨 **상승 편향**이 생긴다.
  // 과열 문턱은 가격 거리라 MOVE_SCALE 을 곱한다(§ MOVE_SCALE — 파도가 작아진 만큼 문턱도 작아져야 한다).
  const m = MOVE_SCALE;
  const e = P.exit;
  const exits: [number, Regime][] = [];
  switch (s.regime) {
    case 'calm':
      // 조용한 장은 스스로 깨지지 않는다 — 무드가 한쪽으로 쏠려야 방향이 생긴다.
      exits.push([e * (0.6 + 2.4 * Math.max(0, sentiment) + 1.5 * greed), 'rally']);
      exits.push([e * (0.55 + 2.2 * Math.max(0, -sentiment) + 1.3 * fear), 'pullback']);
      break;
    case 'rally':
      // 과열 진입(추격매수) — 여기서 급등이 나온다. 적정가 위로 충분히 올라오고 무드가 탐욕일 때만.
      if (stretch > 0.010 * m && sentiment > 0.25) exits.push([e * (1.1 + 4.5 * greed), 'euphoria']);
      exits.push([e * (0.85 + 1.8 * fear), sentiment < -0.1 || fear > 0.3 ? 'pullback' : 'calm']);
      break;
    case 'euphoria':
      // 버블 피로 — 오래 버틸수록, 적정가에서 멀어질수록 무너지기 쉽다(단위당 0.4 상한 — 예전 틱당 상한과 같다).
      // 꼭대기에서 곧장 급락한다 — 상승보다 하락이 빠르다.
      exits.push([clamp(e * (1 + 0.03 * age) + (1.4 / m) * Math.max(0, stretch - 0.02 * m), 0, 0.4), 'panic']);
      exits.push([e, 'pullback']);
      break;
    case 'pullback':
      if (stretch < -0.015 * m && sentiment < -0.4 && fear > 0.45) exits.push([e * (0.4 + 1.5 * fear), 'panic']); // 투매 전환
      exits.push([e * (0.85 + 1.7 * greed), sentiment > 0.1 || greed > 0.3 ? 'rally' : 'calm']);
      break;
    case 'panic': {
      // 공포가 바닥까지 갔을 때만 열리는 마지막 단계 — 투매(항복). 짧고 격렬하다.
      if (fear > 0.8 && sentiment < -0.6) exits.push([e * 0.35, 'capitulation']);
      const settle = e * (0.9 + 1.5 * greed);
      exits.push([settle * 0.3, 'rally']); // 데드캣 바운스
      exits.push([settle * 0.7, 'calm']); // 진정
      break;
    }
    case 'capitulation':
      // 투매는 오래 못 간다 — 팔 사람이 다 팔고 나면 반등한다(V 바닥).
      exits.push([e * 0.6, 'rally']); // 안도 랠리
      exits.push([e * 0.4, 'calm']);
      break;
  }
  const total = exits.reduce((acc, x) => acc + x[0], 0);
  if (total > 0 && Math.random() < 1 - Math.exp(-total * h)) {
    let pick = Math.random() * total;
    for (const [rate, target] of exits) {
      pick -= rate;
      if (pick <= 0) return { regime: target, regimeTicks: 0 };
    }
    return { regime: exits[exits.length - 1][1], regimeTicks: 0 };
  }
  return { regime: s.regime, regimeTicks: age };
}

/** 한 틱의 시장 심리를 굴려 다음 상태와 이번 틱의 체결 성격을 만든다(순수 함수, DB 접근 없음).
 * ⚠ 순수 함수라 그대로 떼어내 장기 시뮬레이션을 돌릴 수 있다(`npm run sim:bot`) — 파라미터를 바꿨다면
 * 반드시 돌려서 장기 안정성(며칠 뒤 가격이 0 으로 붕괴하거나 발산하지 않는지)을 다시 확인할 것.
 *
 * ⚠⚠ `dtSec` = **이 틱이 덮는 벽시계 초**(2026-09-23). 호출자가 직전 커밋(last_run)에서 잰 경과 시간을 틱 수로
 * 나눠 넘긴다 — 폴링 틱은 ~1초, cron 버스트 틱은 ~5초. 관심도(벽시계로 흐름)와 곱해 business time h 가 되고,
 * 가격·국면·심리는 전부 h 로 진행한다(§ 관심도). 그래서 틱을 촘촘히 돌든 드문드문 돌든 **벽시계 기준으로 같은
 * 시장**이 나온다(예전엔 보고 있을 때가 안 볼 때보다 5배 빨리 돌았다).
 * ⚠ 모든 AR 지속계수는 `계수^h`, 모든 사건 확률은 `1 − e^(−율×h)` 로 적는다 — h=1 이면 예전 식과 정확히 같다.
 * 새 항을 추가할 땐 이 규칙을 지킬 것(틱당 상수를 그대로 쓰면 틱 간격에 따라 시장이 달라진다). */
export function nextMarketState(
  s: BotState,
  now: number = Date.now(),
  dtSec: number = TICK_REF_SEC,
): {
  next: BotState;
  ret: number;         // 이번 틱 수익률
  sizeMult: number;    // business time 1단위당 거래량 배수
  buyProb: number;     // 체결이 매수(taker buy)일 확률
  spreadMult: number;  // 호가 스프레드 배수
  bidDepthMult: number; // 매수 사다리 물량 배수(공포장엔 매수벽이 사라진다)
  askDepthMult: number; // 매도 사다리 물량 배수(공포장엔 팔려는 물량이 쌓인다)
  activity: number;    // 세션 활성도(평균 1) — 관심도 목표에만 들어간다(sim 표시용)
  volEff: number;      // 이번 틱의 실효 변동성(테이프 노이즈·스톱헌팅 크기 산정용)
  h: number;           // 이 틱이 흘려보낸 business time — 체결 건수·사건 확률의 단위
  interest: number;    // 이번 틱의 관심도(체결 크기·호가 두께·스프레드에 쓴다)
  bookPace: number;    // 호가 교체 속도(business time 에 하한을 둔 값 — 아무도 없어도 호가는 가끔 움직인다)
  news: number;        // 이번 틱에 뉴스 충격이 있었으면 그 크기(로그), 없으면 0(sim 용)
  event: number;       // 이번 틱의 사건: +1 돌파 추격, −1 손절 연쇄, 0 없음(sim 용)
} {
  const act = sessionActivity(now);
  const dt = clamp(dtSec, 0, DT_MAX_SEC);
  const m = MOVE_SCALE;
  const anchor = s.anchor > 0 ? s.anchor : s.ref;
  const stretch = (s.ref - anchor) / anchor; // 적정가 대비 과열(+)/과매도(-)
  const peak = s.peak > 0 ? Math.max(s.peak, s.ref) : s.ref;
  const trough = s.trough > 0 ? Math.min(s.trough, s.ref) : s.ref;

  // 0) 탐욕/공포 게이지 — 사람이 실제로 보는 기준은 "적정가"가 아니라 **최근 고점과 저점**이다.
  //    고점 대비 얼마나 빠졌나 = 공포, 저점 대비 얼마나 올랐나 = 탐욕. 각각 0~1 로 정규화한다.
  const fear = clamp((peak - s.ref) / peak / GAUGE_FULL, 0, 1);
  const greed = clamp((s.ref - trough) / trough / GAUGE_FULL, 0, 1);
  // 관망이 길어지면 스스로 더 조용해진다(코일) — 그 눌린 에너지는 아래에서 국면이 바뀔 때 터진다.
  const coil = s.regime === 'calm' ? COIL_MIN + (1 - COIL_MIN) / (1 + s.regimeTicks / COIL_HALF) : 1;

  // ── 관심도(§ 관심도) — **벽시계**로 흐른다. 이번 틱의 속도(h)를 정하므로 가격보다 먼저 굴린다. ──
  // 화제성(hype): 몇 시간짜리 느린 성분 — 어떤 날은 종일 붐비고 어떤 날은 종일 한산하다.
  const aH = Math.exp(-dt / HYPE_TAU_SEC);
  let logH = (s.hype > 0 ? Math.log(s.hype) : 0) * aH + gauss() * HYPE_SD * Math.sqrt(1 - aH * aH);
  // 목표값 — 세션 리듬 · 화제성 · 국면(패닉·광기엔 사람이 몰린다) · 공포/탐욕. 오래 관망하면 더 잊힌다.
  const P0 = REGIME_PARAMS[s.regime];
  const heat =
    P0.heat * (s.regime === 'calm' ? CALM_HEAT_FLOOR + ((1 - CALM_HEAT_FLOOR) * (coil - COIL_MIN)) / (1 - COIL_MIN) : 1);
  const logTarget =
    Math.log(INTEREST_BASE * act ** INTEREST_SESSION_GAIN * heat * (1 + INTEREST_FEAR * fear + INTEREST_GREED * greed)) + logH;
  // 로그 공간 OU — 튄 관심은 목표로 식고(반감기 ≈ 3.5분), 그 위에 자연 요동이 얹힌다.
  const aI = Math.exp(-dt / INTEREST_TAU_SEC);
  let logI = s.interest > 0 ? Math.log(s.interest) : logTarget;
  logI = logTarget + (logI - logTarget) * aI + gauss() * INTEREST_SD * Math.sqrt(1 - aI * aI);
  // 뉴스 — 벽시계 Poisson 도착. 거래량이 "갑자기" 터지는 사건의 원천이다. 일부는 방향(호재/악재)을 싣는다.
  let news = 0;
  let newsDir = 0;
  if (Math.random() < 1 - Math.exp(-(NEWS_PER_HOUR / 3600) * act * Math.exp(logH / 2) * dt)) {
    news = NEWS_MIN - Math.log(Math.random() || 1e-9) * NEWS_SCALE;
    logI += news;
    logH += HYPE_FROM_NEWS * news;
    if (Math.random() < NEWS_DIR_CHANCE) newsDir = Math.random() < 0.5 ? -1 : 1; // ⚠ 50:50 — 장기 편향 0
  }
  const interest = clamp(Math.exp(logI), INTEREST_MIN, INTEREST_MAX);
  // ⚠⚠ 이 틱의 business time. 아래 가격·국면·심리는 전부 이 h 로 진행한다.
  const h = (dt / TICK_REF_SEC) * interest;
  let buzz = 0; // 이 틱에 일어난 "눈에 띄는 사건"이 다음 틱 관심도에 얹을 충격(로그)

  // 1) 변동성 클러스터링 — 직전 변동성을 대부분 물려받고(AR(1)) 드물게 충격으로 튄다.
  //    ⚠ business time 으로 적은 식이다: h=1 이면 예전 `0.9·vol + 0.1·e^(0.45g)` 와 같고, h 가 작으면 노이즈가
  //    √(1−a²) 로 줄어 여러 틱을 합쳐도 같은 분포가 나온다.
  const aV = 0.9 ** h;
  let vol =
    s.vol * aV +
    (1 - aV) * VOL_SHOCK_MEAN +
    0.1 * Math.sqrt((1 - aV * aV) / (1 - 0.81)) * (Math.exp(gauss() * 0.45) - VOL_SHOCK_MEAN);
  if (Math.random() < 1 - Math.exp(-0.0202 * h)) vol *= 1.8 + Math.random() * 1.4;
  vol = clamp(vol, 0.35, 4.5);
  // ⚠ 레버리지 효과 — 같은 크기라도 **떨어진 뒤가 오른 뒤보다 시끄럽다**. 공포 게이지로 이번 틱에만
  //    증폭하고(상태엔 안 저장) 넘긴다 — 저장하면 AR(1) 에 곱해져 공포가 이어지는 동안 기하급수로
  //    커지고 상한(clamp)에 붙어버린다. (세션 리듬은 더 이상 여기 없다 — 관심도가 속도로 가져간다.)
  //    ⚠ 크기만 키운다 — 방향은 여전히 반반이다(§ 마팅게일 문단).
  const volEff = vol * (1 + 0.4 * fear) * coil;

  // 2) 군중 심리 — 최근 추세(군중이 체감하는 `drift`)·과열도·고저점 대비 위치가 쌓여 탐욕/공포가 된다(국면 전이의 방아쇠).
  //    무드는 자기 자신을 되먹여(군집, herding) 한 번 쏠리면 한동안 유지된다(s(1-s²) 라 극단에선 0 이 되어 포화 — 실효
  //    지속계수 ≤ 0.96 이므로 발산 불가). ⚠ business time 식: `s·a^h + push·(1−a^h)/(1−a)` — h=1 이면 `s·a + push`.
  //    가격 거리에 곱하는 계수(45, 1.6)는 ÷MOVE_SCALE — 진폭이 줄어도 심리는 같은 세기로 반응해야 한다.
  //    ⚠ 심리는 가격을 움직이지 않는다(2026-10-28) — 변동성·거래량·호가 모양·체결 성격만 바꾼다.
  const herd = HERD_GAIN * s.sentiment * (1 - s.sentiment * s.sentiment);
  const push = herd + (TREND_MOOD / m) * s.drift + (1.6 / m) * stretch + 0.05 * (greed - 1.2 * fear);
  const aM = MOOD_PERSIST ** h;
  const sentiment = clamp(
    s.sentiment * aM + (push * (1 - aM)) / (1 - MOOD_PERSIST) + newsDir * NEWS_MOOD * Math.min(1, news / (2 * Math.LN2)),
    -1,
    1,
  );

  const { regime, regimeTicks } = nextRegime(s, stretch, sentiment, fear, greed, h);
  const P = REGIME_PARAMS[regime];
  if (regime !== s.regime) buzz += P.buzz; // 패닉·광기가 시작되면 사람이 몰린다

  // 코일 해제 — 오래 눌려 있던 관망이 깨지는 순간 **변동성이** 터진다(수축 후 확장, 방향은 반반 — § COIL_BURST).
  if (s.regime === 'calm' && regime !== 'calm') {
    const burst = COIL_BURST * Math.min(1, s.regimeTicks / COIL_FULL_TICKS);
    vol = clamp(vol * (1 + burst), 0.35, 4.5);
    buzz += 0.4 * burst;
  }

  // 3) 머뭇거림 — 라운드넘버와 전 고점·전 저점 근처에서 **움직임이 작아진다**(§ LEVEL_DAMP). 가격이 그 근처에 오래 머물러
  //    차트엔 지지·저항으로 보이지만, 어느 쪽으로 빠질지는 반반이다. 무드가 극단이면(확신에 찬 군중) 그런 자리를 안 본다.
  //    ⚠ 격자 간격은 실제 가격(틱 개수)이라 그대로 두고, 영향권만 진폭에 맞춰 줄인다.
  const doubt = 1 - Math.abs(sentiment);
  let damp = 1;
  for (const g of ROUND_MAGNETS) {
    const stepPx = g.ticks * virtualTick(s.ref);
    const dist = Math.abs(Math.round(s.ref / stepPx) * stepPx - s.ref) / s.ref;
    const zoneR = g.zone * m;
    if (dist < zoneR) damp *= 1 - g.damp * doubt * (1 - dist / zoneR);
  }
  const gapUp = (peak - s.ref) / s.ref; // 전 고점까지 남은 거리(>0 이면 고점 아래)
  const gapDown = (s.ref - trough) / s.ref;
  const zone = LEVEL_ZONE * m;
  const dead = LEVEL_DEAD * m;
  if (gapUp > dead && gapUp < zone) damp *= 1 - LEVEL_DAMP * (1 - gapUp / zone) * doubt;
  if (gapDown > dead && gapDown < zone) damp *= 1 - LEVEL_DAMP * (1 - gapDown / zone) * doubt;

  // 4) 이번 틱 수익률 — ⚠⚠ **기대값이 정확히 0** 이다(§ 마팅게일 문단). 모든 항이 부호 대칭이고, 상태(국면·심리·게이지·
  //    레벨)는 크기에만 곱해진다. 그래서 `E[다음 공정가] = 지금 공정가` 이고 유저가 볼 수 있는 어떤 신호로도 방향 엣지가 없다.
  //    ⚠ 새 항을 더할 땐 부호를 상태에서 정하지 말 것 — 정하는 순간 그 상태를 읽는 사람이 돈을 번다.
  //    · 노이즈: 단위당 sd = TICK_NOISE × 진폭 × 실효 변동성 × 국면 배수 × 머뭇거림, × √h
  //    · 팻테일(가끔 평소의 2~4배) — 노이즈에만 곱한다(부호와 독립)
  //    · 점프(급등·급락) — 들뜬 시장(공포·탐욕)일수록 잦고, 부호는 반반
  //    · 방향 뉴스 — 그 자리에서 한 번에 반영된다(부호는 위에서 반반으로 뽑았다)
  const sigma = TICK_NOISE * m * volEff * P.volMult * damp * Math.min(VOL_INTEREST_CAP, (interest / VOL_INTEREST_REF) ** VOL_INTEREST_GAIN);
  let noise = gauss() * sigma * Math.sqrt(h);
  if (Math.random() < 1 - Math.exp(-0.0253 * h)) {
    noise *= 2 + Math.random() * 2;
    buzz += FAT_TAIL_BUZZ;
  }
  let ret = noise;
  if (Math.random() < 1 - Math.exp(-JUMP_RATE * (0.3 + fear + greed) * h)) {
    ret += (Math.random() < 0.5 ? -1 : 1) * (JUMP_MIN + JUMP_RAND * Math.random()) * m * volEff;
    buzz += JUMP_BUZZ;
  }
  if (newsDir !== 0) ret += newsDir * NEWS_JUMP * (news / Math.LN2);
  ret = clamp(ret, -0.5, 0.5); // 안전장치(대칭 — 기대값을 건드리지 않는다)

  // ⚠ 다음 공정가. **틱에 스냅하지 않는다**(§ BotState.ref) — 한산한 틱은 한 틱보다 작게 움직이는데 매번
  //   반올림하면 그 이동이 전부 버려져 가격이 얼어붙는다. 반올림은 D1 에 쓸 때(ref_price)만 한다.
  //   클램프는 **시세 범위가 아니라 0·Infinity 만 막는 안전장치**다(§ _shared.VIRTUAL_PRICE_MIN).
  const ref = clamp(s.ref * (1 + ret), VIRTUAL_PRICE_MIN, VIRTUAL_PRICE_MAX);

  // 군중이 체감하는 추세 — 실현 수익률의 지수평균(단위당). h→0 이면 (1−a^h)/h → −ln a 라 한산한 틱도 잘 정의된다.
  const aD = TREND_PERSIST ** h;
  const drift = clamp(s.drift * aD + (h > 0 ? ((1 - aD) / h) * ret : 0), -0.02 * m, 0.02 * m);

  // § 사건 — 최근 고점 돌파(FOMO 추격매수)와 최근 저점 붕괴(손절 연쇄). 실제 차트에서 사람이 읽는 사건은
  //   대부분 이 둘이다. 그 방향으로 이미 쏠려 있을 때만 발동하므로 평상시엔 아무 일도 안 일어난다.
  //   ⚠⚠ 2026-10-28: 사건은 **변동성·관심도**로만 드러난다(§ EVENT_VOL) — 예전의 drift 킥은 "뚫리면 따라 타기" 엣지였다.
  //   ⚠ 발동 확률은 "이번 틱에 전 고점(저점)을 넘어선 거리"에 비례한다(2026-09-23) — 한 점 조건(ref ≥ peak)은 틱이
  //   굵을수록 참일 확률이 커서 cron(5초 틱)과 폴링(1초 틱)의 사건 빈도가 달랐다. 돌파 거리의 누적은 틱 간격과 무관하다.
  const brokeUp = Math.max(0, ref - peak) / peak / m; // 진폭 무관(예전 단위)으로 잰 돌파 거리
  const brokeDown = Math.max(0, trough - ref) / trough / m;
  let event = 0;
  if (brokeUp > 0 && s.sentiment > 0.22 && Math.random() < 1 - Math.exp(-FOMO_RATE * brokeUp * (0.55 + 1.1 * greed))) {
    event = 1;
  } else if (
    brokeDown > 0 &&
    s.sentiment < -0.22 &&
    Math.random() < 1 - Math.exp(-CASCADE_RATE * brokeDown * (0.55 + 1.1 * fear))
  ) {
    event = -1;
  }
  if (event !== 0) {
    vol = clamp(vol * EVENT_VOL, 0.35, 4.5);
    buzz += EVENT_BUZZ;
  }

  // 5) 거래량은 움직임 크기와 국면에 반응한다 — 큰 봉엔 큰 거래량, 패닉엔 폭증(공포가 거래를 만든다).
  //    ⚠ 움직임 크기는 business time 기준으로 잰다(|ret|/√h) — 벽시계로 재면 관심도가 높은 틱이 "큰 움직임"
  //    으로 이중 계상된다(관심도는 이미 체결 건수로 거래량에 들어간다). 기준 폭은 노이즈 단위(TICK_NOISE)에 묶는다.
  //    ⚠ 탐욕 쪽에도 배수를 준다(2026-08-26) — "급등하면 매수도 많이 붙어야" 급등처럼 보인다.
  const intensity = clamp(0.5 + Math.abs(ret) / (VOLUME_MOVE_UNIT * TICK_NOISE * m * Math.sqrt(Math.max(h, 0.05))), 0.45, 6);
  const nextAnchor = anchor + (ref - anchor) * (1 - (1 - ANCHOR_FOLLOW) ** h);
  // 호가 깊이의 비대칭 — 공포장엔 매수벽이 걷히고 매도벽이 쌓인다(그래서 같은 크기 시장가 매도라도
  // 패닉 때 훨씬 깊게 파고든다). 탐욕장은 반대. 심리가 유동성으로 드러나는 부분이다.
  // ⚠ 공정가는 이걸 모른다 — 유저 시장가의 체결 비용만 달라진다(다음 방향과는 무관).
  const lean = clamp(sentiment, -1, 1);
  const decay = 1 - (1 - EXTREME_DECAY) ** h;
  // 관심도는 사건으로 튄다(다음 틱부터 반영). ⚠⚠ **이미 관심이 높을수록 사건 하나가 더하는 관심은 줄어든다**(BUZZ_SAT).
  // 사건은 business time 으로 일어나므로(관심도가 높을수록 초당 사건이 많다) 그대로 두면 "관심 → 사건 → 관심"이 스스로
  // 커지는 폭주가 된다 — 첫 구현에서 관심도가 상한(10)에 붙어 한 주 내내 과열이었다(Hawkes 과정의 분기비 > 1).
  const buzzEff = (buzz * BUZZ_SAT) / (BUZZ_SAT + interest);
  const nextInterest = clamp(interest * Math.exp(buzzEff), INTEREST_MIN, INTEREST_MAX);
  const nextHype = clamp(Math.exp(logH), 0.2, 5);
  // 체결 방향(테이커) — **이번 틱의 움직임 그 자체**에서 나온다(사는 쪽이 몰려서 올랐다). 크게 움직인 틱일수록 한쪽으로
  // 쏠리고, 군중 무드가 조금 얹힌다. ⚠ 2026-10-28 전엔 국면마다 고정 편향(takerBias, 공포장 −0.46)이 있었다 — 가격 방향과
  // 무관하게 테이프만 한쪽으로 쏠렸다. 이 값은 테이프 라벨·체결가 바운스에만 쓰이고 공정가는 건드리지 않는다.
  const z = ret / Math.max(1e-12, sigma * Math.sqrt(Math.max(h, 1e-6)));
  return {
    next: {
      ref,
      drift,
      vol,
      sentiment,
      anchor: nextAnchor,
      regime,
      regimeTicks,
      // 고점/저점 기억은 새 극값이면 즉시 갱신되고, 아니면 현재가 쪽으로 서서히 잊힌다.
      peak: Math.max(ref, peak - (peak - ref) * decay),
      trough: Math.min(ref, trough + (ref - trough) * decay),
      interest: nextInterest,
      hype: nextHype,
    },
    ret,
    sizeMult: P.sizeMult * intensity * (1 + 0.5 * fear + 0.4 * greed) * coil * FLOW_NORM,
    buyProb: clamp(0.5 + 0.32 * Math.tanh(0.9 * z) + 0.08 * lean, 0.05, 0.95),
    // 변동성이 크면 마켓메이커가 물러나 호가가 벌어진다(국면 배수까지 곱하되 상한을 둔다 — 안 두면
    // 투매 때 깊은 레벨이 몇 %씩 벌어져 시장가 슬리피지가 비현실적으로 커진다). 한산할 땐 경쟁하는
    // 마켓메이커가 적어 조금 벌어진다(QUIET_SPREAD).
    spreadMult: clamp((0.75 + 0.45 * volEff) * P.spread * (1 + QUIET_SPREAD * clamp(1 - interest, 0, 1)), 0.6, 3.2),
    bidDepthMult: clamp(P.bidDepth * (1 + 0.35 * lean), 0.2, 2.2),
    askDepthMult: clamp(P.askDepth * (1 - 0.35 * lean), 0.2, 2.2),
    activity: act,
    volEff,
    h,
    interest,
    bookPace: Math.max(h, (BOOK_PACE_FLOOR * dt) / TICK_REF_SEC),
    news,
    event,
  };
}

/**
 * 마켓메이커 한 틱(requote): 봇 호가를 새로 깔고, 합성 체결을 여러 건 찍어 테이프/거래량을 만들고,
 * 유저 지정가 "벽"을 존중(클램프+소비)하고, 대기 중 유저 지정가를 walking 매칭한다. prev 상태에서
 * 심리 모델을 한 스텝 굴려 다음 상태를 반환. now 는 이 틱의 기준 시각(항상 현재 이후 — 과거면 마감된
 * 봉이 변조된다). 심리 상태는 갱신하지만 last_run 은 건드리지 않는다(게이트는 호출자 담당).
 */
/** 유저 지정가 "벽" 조회 결과(가격대별 합계) — 한 실행 동안 바뀌지 않으므로 호출자가 1회만 읽어 넘긴다. */
interface WallRow {
  side: string;
  price: number;
  size: number;
  /** 그 가격대가 다시 체결될 수 있는 가장 이른 시각(ms, § wallsOf) — 테스트·sim 처럼 모르면 0 */
  readyAt: number;
}

/** 이 틱에서 봇 가격을 가두는 유저 벽 — 최우선 매수(가장 비싼 유저 매수)와 최우선 매도(가장 싼 유저 매도).
 * ⚠⚠ **걸려 있는 유저 지정가는 전부 경계다**(2026-10-02, 예전엔 기준가 너머의 비-marketable 주문만). 예전 규칙은 "현재가보다
 * 위의 매수"를 벽에서 뺐는데, 큰 매수가 걸리면서 사다리를 먹으면 기준가가 체결 평균(그 매수가 아래)으로 내려가 **그 순간 벽에서
 * 빠졌고**, 봇은 그 매수를 무시한 채 아래에서 봇끼리 체결했다(제보: 0.7 에 1조 개 매수를 걸어도 0.68 에 막 매도·체결된다).
 * 실제 거래소에선 0.7 매수가 남아 있는 한 0.7 아래 체결은 있을 수 없다(팔 사람은 0.7 에 판다). 유저 주문끼리 서로 교차하면
 * (같은 계정의 양방향 주문 등 — 유저끼리는 직접 체결되지 않는다) 둘 다 지킬 수 없어서 그때만 예전 규칙(기준가 너머만)으로 고른다. */
function pickWalls(rows: WallRow[], ref: number) {
  const pick = (beyondOnly: boolean) => {
    let bid: WallRow | null = null;
    let ask: WallRow | null = null;
    for (const r of rows) {
      if (!(r.size > EPS) || !(r.price > 0)) continue;
      if (r.side === 'long' && (!beyondOnly || r.price <= ref) && (!bid || r.price > bid.price)) bid = r;
      else if (r.side === 'short' && (!beyondOnly || r.price >= ref) && (!ask || r.price < ask.price)) ask = r;
    }
    return { bid, ask };
  };
  const all = pick(false);
  return all.bid && all.ask && all.bid.price >= all.ask.price ? pick(true) : all;
}

/** 한 틱의 결과. ⚠ D1 을 전혀 건드리지 않는다(§ 봇 틱은 메모리에서, 커밋은 한 번에). */
interface TickResult {
  next: BotState;
  tape: TapeTrade[];
  book: BotBook;
  /** 이 틱이 찍은 합성 체결들의 OHLCV(캔들 누적용). ⚠ 체결이 0건인 틱은 `null` 이다(§ 관심도 — 한산한 초엔
   * 아무도 안 산다). 그 틱은 캔들을 건드리지 않는다(거래량 0 짜리 봉 조각을 만들지 않게). */
  bar: CandleBar | null;
  /** 합성 체결 명목금액 합(봇 수수료 산정용). */
  notional: number;
  actor: string;
  /** 사다리를 건너뛴 틱이면 그 몫(§ LadderDebt) — 다음 틱에 넘긴다. 사다리를 만든 틱은 `null`(다 갚았다). */
  debt: LadderDebt | null;
  /** 이 틱 뒤의 **체결 가능한 가격**(유저 벽 안으로 가둔 공정가) — D1 의 `ref_price`·마크·트리거 경로는 이 값이다.
   * `next.ref` 는 벽과 무관하게 흐르는 공정가다(§ simulateTick 벽 문단, 2026-10-28). 벽이 없으면 둘이 같다. */
  px: number;
}

/** 버스트에서 **사다리를 건너뛴 틱들이 남긴 몫**(2026-10-01, cron CPU 초과 수정 — § runBotTicks).
 *
 * ⚠⚠ cron 은 1분치를 12틱으로 몰아 도는데, 예전엔 **매 틱 사다리(44슬롯)를 새로 만들었다**. 그런데 중간 틱의
 * 사다리는 아무도 보지 않고 다음 틱으로 넘겨질 뿐이며, 체결(테이프·캔들)은 사다리와 무관하게 mid·스프레드로
 * 찍힌다 — 즉 커밋되는 결과를 바꾸는 건 **마지막 사다리 하나**뿐이다. 그 쓸모없는 재구성이 cron 1회 CPU 의
 * 절반 남짓이었고, 무료 플랜 10ms 를 계속 넘겨 **cron 이 통째로 죽었다**(prod: 7회 연속 exceededCpu — 차트에
 * 10~30분 공백, 같은 실행의 트리거 sweep 도 함께 증발). 그래서 중간 틱은 사다리를 건너뛰고 아래 셋만 쌓아 두었다가
 * 마지막 틱이 한 번에 갚는다. 셋 다 **틱마다 굴린 것과 같은 결과**가 되는 양이다:
 *   · passLow/passHigh — 규칙 ①(가격이 지나간 자리는 체결됐다)은 "어느 틱에서든 지나갔으면"이라 구간의 합집합
 *   · pace — 규칙 ②(취소·재호가)는 틱마다 독립인 `1−(1−p)^pace` 라 거듭 곱하면 지수가 더해진다
 * (깊이·스프레드 배수는 마지막 틱 것을 쓴다 — 사다리를 그 순간의 시장에 맞춰 까는 것이니 그게 맞다.)
 * ⚠ 폴링(1초 1틱)은 늘 마지막 틱이라 예전과 완전히 같다. */
export interface LadderDebt {
  passLow: number;
  passHigh: number;
  pace: number;
}

/**
 * 봇 한 틱 — **순수 함수**다(2026-08-14, 무료 플랜 전환 ③④).
 *
 * 예전엔 이 함수가 직접 D1 을 읽고(벽 조회) 쓰고(batch) 대기 지정가 sweep 까지 돌려서 **틱 하나가
 * D1 쿼리 ~14개**를 먹었다. cron 은 한 번에 24틱을 도니 invocation 당 ~400쿼리 — Workers **무료 플랜의
 * invocation당 D1 쿼리 한도 50** 을 8배 넘긴다(유료는 1,000이라 안 보였다). 게다가 틱마다 상태 행과
 * 캔들 3행을 다시 써서 쓰기의 63%가 여기서 나왔다.
 *
 * 지금은 계산만 하고 아무것도 안 쓴다 → 호출자(runBotTicks)가 N틱을 메모리에서 이어 돌린 뒤
 * **결과를 단일 batch 로 한 번만** 커밋한다. 틱 수를 늘려도 D1 왕복·쓰기가 안 늘어나므로
 * 가격 경로의 촘촘함(=품질)과 비용이 분리된다.
 *
 * ⚠ **순서가 뒤집혀 있다(2026-09-08)**: 체결(테이프)을 먼저 찍고 **그 결과로** 사다리를 만든다.
 * 사다리가 이전 틱의 사다리를 물려받기 때문이다(§ keepResting) — 이번 틱에 가격이 지나간 자리의
 * 호가는 "체결된 것"이라 사라져야 하고, 그걸 알려면 이번 틱의 고가·저가가 먼저 있어야 한다.
 * ⚠ 그래서 `prevBook` 을 받는다. 호출자는 직전 틱이 만든 사다리(첫 틱이면 D1 의 `book_json`)를
 * 그대로 넘겨야 한다 — **유저 체결이 파먹은 자리가 그 안에 남아 있어야** 시장충격이 호가창에 남는다.
 * ⚠ `opts.skipBook` 이면 사다리를 만들지 않고 `prevBook` 을 그대로 돌려주며 그 몫을 `debt` 로 넘긴다
 * (§ LadderDebt — 버스트의 중간 틱). 다음 틱은 받은 `debt` 를 `opts.debt` 로 넘겨야 한다.
 */
export function simulateTick(
  prev: BotState,
  prevTape: TapeTrade[],
  prevBook: BotBook,
  wallRows: WallRow[],
  now: number,
  dtSec: number = TICK_REF_SEC,
  opts: { skipBook?: boolean; debt?: LadderDebt | null } = {},
): TickResult {
  // ⚠ 벽시계와 **이 틱이 덮는 초**를 심리 모델에 넘긴다 — 하루 리듬과 관심도(§ 관심도)가 이 값으로 결정된다.
  const step = nextMarketState(prev, now, dtSec);
  const latent = step.next.ref; // 공정가 — 벽과 무관하게 흐른다(아래 ⚠⚠⚠ 2026-10-28)
  const actor = BOT_USER_IDS[Math.floor(Math.random() * BOT_USER_IDS.length)];

  // ⚠ 유저가 걸어둔 지정가 "벽"을 존중한다(가짜 high 버그 수정). 랜덤워크 기준가가 유저의 최우선 매도벽
  // 위로 올라가거나 최우선 매수벽 아래로 내려가면, 실제 시장이라면 그 벽을 먼저 소비해야 하므로 기준가·
  // 합성체결을 벽 너머에 찍으면 안 된다. → 기준가를 [최우선 매수벽, 최우선 매도벽] 안으로 클램프하고,
  // 벽에 눌리면(press) 그 벽 가격에 봇 호가를 하나 놓아 아래 sweep 이 벽을 실제 체결로 조금씩 소비하게 한다.
  // ⚠ 가격뿐 아니라 **그 가격의 총 물량**까지 받아온다 — 벽을 얼마나 물어뜯을지가 벽 크기에 비례해야
  // 하기 때문(아래 wallAbsorbSize). 예전엔 가격만 알아서 100만주 벽이든 5천주 벽이든 똑같이 5천주씩만
  // 먹었고, 그래서 큰 벽 앞에서 몇십 분씩 가격이 굳어버렸다("봇이 쫄보라 큰 벽을 못 뚫는 느낌").
  // ⚠ 벽 목록은 **틱마다가 아니라 실행마다** 읽는다(호출자가 넘겨준다) — 한 invocation 안에서는 유저
  // 주문이 새로 들어올 수 없어 값이 안 변하는데, 틱마다 읽으면 그것만으로 쿼리가 틱 수만큼 늘어난다.
  // 단, 어느 호가가 "벽"인지는 그 틱의 기준가(prev.ref)에 따라 달라질 수 있으므로 **판정은 매 틱 다시** 한다.
  // ⚠⚠ 벽은 **걸려 있는 유저 지정가 전부**다(§ pickWalls, 2026-10-02) — 현재가보다 위의 매수·아래의 매도도 포함한다. 예전엔
  // marketable 주문을 뺐다(2026-07-24, "시세 1.0 에 0.5 청산 예약 하나로 시장이 0.5 로 끌려간다") — 하지만 걸려 있다는 건 사다리를
  // 다 먹고도 남았다는 뜻이라 그 주문이 곧 최우선호가이고, 빼면 봇이 그 주문을 건너뛰고 너머에서 봇끼리 체결했다(제보: 0.7 에 1조 개
  // 매수를 걸어도 0.68 에 체결). 교착은 아래 흡수 호가가 푼다.
  // ⚠⚠⚠ **벽이 가두는 건 체결 가능한 가격(`ref` = px)이지 공정가(`latent`)가 아니다**(2026-10-28). 예전엔 공정가 자체를 벽에 붙여
  // 다음 틱이 거기서 다시 출발했다 — 벽 아래로 갈 움직임이 통째로 버려지니 가격이 **반사벽**처럼 튕겼고, 그 결과 ①롱을 들고 바로
  // 아래에 매수벽을 깔면 하락이 그 벽에서 멈췄고 ②양쪽에 벽을 깔면 가격이 그 사이에 갇혀 매수벽에서 사고 매도벽에서 파는 왕복이
  // 공짜 돈이 됐다(벽 체결엔 역선택이 없었다). 지금은 공정가가 벽과 무관하게 계속 흐르고(상태 `ref`·D1 `fair`), 체결·사다리·마크만
  // 벽 안에 둔다. 공정가가 벽 너머로 반 스프레드 넘게 가면 그 벽은 **비싼 매수(싼 매도)** 라 봇이 벽을 통째로 받아가고(실거래소에서
  // 모두가 그 매수에 던지는 것과 같다 — § deep), 벽이 사라지면 가격이 공정가로 간다. "0.7 매수가 남아 있는 한 0.7 아래 체결은 없다"는
  // 그대로다 — 달라진 건 그 매수가 시장보다 비싸면 먼저 다 채워진다는 것이다.
  const walls = pickWalls(wallRows, prev.ref);
  const wallAsk: number | null = walls.ask ? walls.ask.price : null;
  const wallAskSize = walls.ask ? walls.ask.size : 0;
  const wallAskReady = walls.ask ? walls.ask.readyAt : 0;
  const wallBid: number | null = walls.bid ? walls.bid.price : null;
  const wallBidSize = walls.bid ? walls.bid.size : 0;
  const wallBidReady = walls.bid ? walls.bid.readyAt : 0;
  /** 공정가 → 이 틱의 벽 안 가격(체결 가능한 가격). */
  const insideWalls = (p: number) => (wallAsk != null && p > wallAsk ? wallAsk : wallBid != null && p < wallBid ? wallBid : p);
  // 직전 틱의 체결 가능한 가격 — 이번 틱 체결은 여기서 출발한다(공정가가 벽 너머에 있었으면 벽 가격에서).
  const prevPx = insideWalls(prev.ref);
  let ref = latent;
  let press: 'up' | 'down' | null = null;
  if (wallAsk != null && ref > wallAsk) {
    ref = roundOx(wallAsk);
    press = 'up'; // 매도벽에 눌림 — 봇이 벽 가격에 매수호가를 놓아 벽을 소비
  } else if (wallBid != null && ref < wallBid) {
    ref = roundOx(wallBid);
    press = 'down'; // 매수벽에 눌림 — 봇이 벽 가격에 매도호가를 놓아 벽을 소비
  }

  // ⚠⚠ 개별 합성 체결도 벽 안에서만 찍는다 — 그리고 **벽 가격이나 그 너머에 찍힐 체결은 봇끼리 체결이 아니다**(2026-10-02).
  // 0.7 매수가 걸려 있으면 그 가격 이하에 팔려는 물량은 전부 그 매수가 받아야 한다(가격 우선). 예전엔 그런 체결을 벽 가격으로
  // 끌어올려(clampToWalls) 봇끼리 찍었다 — "0.7 에 체결되는데 내 0.7 매수는 안 채워진다". 지금은 테이프에 찍지 않고 그 물량을
  // 모아(absorbedAtBid/AtAsk) 아래 흡수 호가에 얹는다 → sweep 이 그 물량을 유저 주문에 **유저 가격으로** 체결한다(유저 체결로 찍힌다).
  let absorbedAtBid = 0; // 유저 매수벽 이하에 찍힐 뻔한 물량(→ 벽 가격의 봇 매도호가)
  let absorbedAtAsk = 0; // 유저 매도벽 이상에 찍힐 뻔한 물량(→ 벽 가격의 봇 매수호가)
  let printed = 0; // 실제로 테이프에 찍힌 건수(전부 흡수됐으면 봉도 없다)
  // ── 이번 틱의 체결(테이프) ─ ⚠ 사다리보다 **먼저** 계산한다(§ 함수 주석: 지나간 자리의 호가는 체결된다)
  // 합성 체결을 여러 건 찍는다. ⚠ 예전엔 전부 같은 가격(ref)이라 봉 안에 구조가 없었다(몸통만 있고
  // 꼬리가 없는 캔들) — 지금은 직전 기준가에서 새 기준가로 "걸어가면서" 노이즈를 얹어 찍으므로 봉마다
  // 시가/고가/저가/종가가 제대로 생긴다.
  // ⚠⚠ **마지막 체결을 기준가에 맞추지 않는다**(2026-09-23). 예전엔 그 틱의 마지막 체결가를 ref 로 강제했는데,
  // 관심도가 낮아 한 틱에 체결이 0~1건이 되자 **한산한 시장의 체결이 전부 호가 한가운데(mid)** 에 찍혔다 —
  // 실제 거래소에선 있을 수 없는 가격이고, 매수는 매도호가에·매도는 매수호가에 찍히는 호가 바운스가 통째로
  // 사라진다. 지금은 모든 체결이 호가(bid/ask)에 찍히고 ref 는 공정가(mid)로 남는다 — 캔들 종가(마지막 체결가)와
  // 헤더 현재가(mark = ref)가 반 스프레드쯤 다를 수 있는 건 실제 거래소의 last/mark 와 같다. 헤더·청산가는
  // 서버와 같은 mark 를 쓴다(§ state.ts `mark`, 차트는 가상 코인에서 setPrice 를 안 한다).
  // 건수·크기는 심리 모델의 sizeMult(국면·움직임 크기)에 비례한다 — 건수는 √배, 평균 크기는 1배로
  // 나눠 걸어서 거래량이 sizeMult^1.5 로 반응한다(패닉엔 "자주 그리고 크게" 체결된다).
  // ⚠ 개별 수량은 여기서 정하지 않는다 — 계층 분포(orderSize)가 개미/세력/고래를 섞는다.
  // ⚠ 체결은 **균일하게 도착하지 않는다**(2026-09-07) — 조용하다가 한꺼번에 몰린다(주문 흐름의 군집).
  // 예전엔 건수가 매 틱 6~14 균등분포라 테이프가 기계적으로 일정한 속도로 흘렀다. 지금은 낮은 확률로
  // "몰리는 틱"이 있고 평상시는 그보다 한산하다 — **가중평균이 1** 이라(FLURRY_MEAN) 캔들 거래량
  // 기대값은 그대로다(분포만 바뀐다).
  // ⚠⚠ **건수는 Poisson(λ), λ ∝ business time h**(2026-09-23, § 관심도). 예전엔 매 틱 최소 2건이 보장돼서
  // 새벽이든 아니든 1초에 10여 건이 흘렀다. 지금은 관심도가 낮으면 λ 가 1 밑으로 내려가 **체결이 없는 초가
  // 흔하고**, 거래가 몰리면 1초에 수십 건이 쏟아진다. 한 틱이 덮는 시간(dtSec)에도 비례하므로 폴링(1초 틱)과
  // cron(5초 틱)이 벽시계당 같은 체결 흐름을 만든다.
  const flurry =
    Math.random() < FLURRY_CHANCE ? FLURRY_MULT * (0.8 + 0.4 * Math.random()) : LULL_MULT * (0.85 + 0.3 * Math.random());
  const nRaw = poisson((BOT_TRADES_PER_UNIT * step.h * Math.sqrt(step.sizeMult) * flurry) / FLURRY_MEAN);
  const nTrades = Math.min(PRINTS_PER_TICK_MAX, nRaw);
  // 상한에 잘린 건수만큼 한 건을 키운다 — 안 그러면 cron 이 급등 구간을 5초 틱으로 돌 때 거래량이 조용히 깎인다.
  const capScale = nRaw > nTrades ? nRaw / nTrades : 1;
  // 사람이 몰리면 큰손도 들어온다 — 관심도가 높을수록 평균 체결 크기가 조금 커진다(√√ 로 완만하게).
  const tradeMean = BOT_TRADE_MEAN * step.sizeMult * clamp(step.interest ** 0.2, 0.7, 1.4) * capScale;
  // ── 스톱 헌팅(유동성 사냥) ────────────────────────────────────────────────
  // 낮은 확률로 한 틱 안에서 한쪽을 훅 찔렀다가 되돌아온다 → 봉에 **긴 꼬리**가 남는다. 방향은
  // **군중과 반대**다(다들 롱이면 아래를 찔러 손절을 털고 올라온다) — 실제 시장에서 사람들이 제일
  // 억울해하는 그 움직임이고, 이게 없으면 봉이 죄다 몸통뿐이다.
  // ⚠ 기준가(ref=공정가)는 건드리지 않는다 — 장기 안정성(§ npm run sim:bot)과 완전히 분리되고, 트리거
  // 판정(SL/TP·조건부)도 기준가 경로만 보므로 "꼬리에 스탑이 털렸다"는 논란이 생기지 않는다. 예전
  // jitter 가 만들던 봉 고저와 성격이 같다(테이프에 실제로 찍힌 체결이라 유령 가격도 아니다).
  // ⚠ 발생률은 business time 단위, 크기는 진폭(√MOVE_SCALE)에 맞춘다 — 한산한 시장에선 헌팅도 드물고 얕다.
  const huntRoll =
    nTrades >= 5 && Math.random() < 1 - Math.exp(-HUNT_CHANCE * (0.6 + 0.9 * Math.abs(prev.sentiment)) * step.h);
  const huntDir = prev.sentiment >= 0 ? -1 : 1;
  const huntMag = huntRoll ? (HUNT_MIN + Math.random() * HUNT_RAND) * Math.sqrt(MOVE_SCALE) * step.volEff : 0;
  const huntLen = huntRoll ? 1 + Math.floor(Math.random() * 3) : 0;
  const huntAt = huntRoll ? 1 + Math.floor(Math.random() * Math.max(1, nTrades - 1 - huntLen)) : -1;
  let volume = 0;
  let buyVolume = 0; // 테이커 방향별 거래량(§ CandleBar) — 24시간 체결강도의 원본
  let notionalSum = 0; // 봇 수수료 산정용(합성 체결의 명목금액 합)
  // 봉은 **체결만으로** 만든다(체결이 없으면 봉도 없다). 사다리 규칙 ①(지나간 자리는 체결됐다)은 아래에서
  // 이 범위에 ref 를 더해 판정한다 — 호가가 새 공정가를 넘어 교차된 채 남지 않게.
  let high = -Infinity;
  let low = Infinity;
  let open = ref;
  let close = ref;
  // 이번 틱의 체결은 행이 아니라 링 버퍼에 얹힌다(§ 봇 합성 체결 테이프). 호출자가 준 배열을 복사해
  // 쓰는 이유: 이 batch 가 실패하면 호출자의 테이프가 오염되지 않아야 다음 틱이 깨끗한 상태로 재시도한다.
  const tape = prevTape.slice();
  // ⚠ 라벨(taker 방향)과 가격은 **절대 독립적으로 뽑지 않는다**. 2026-08-19 에 라벨을
  // `Math.random() < buyProb` 로 가격과 무관하게 뽑아서 상승틱의 38.9%가 빨강, 하락틱의 43.1%가 초록으로
  // 찍힌 적이 있다(실측 9.4만 건 — "체결 롱숏 색깔이 반대인 것 같다" 제보). 그때는 가격에서 라벨을
  // 되짚어(tick rule) 고쳤고, 아래에서는 한 걸음 더 가서 **방향이 가격을 만들도록** 인과를 바로 세웠다.
  // ⚠⚠ **가격은 "누가 호가를 때렸나"에서 나온다**(2026-09-07 재설계). 예전엔 체결가를 `walk × 가우시안
  // 지터`로 뽑고 그 방향에서 라벨을 되짚었다(tick rule) — 라벨 자체는 맞았지만 **원인과 결과가 뒤바뀐**
  // 모델이라 테이프가 호가창과 따로 놀았다: 체결가가 최우선 매수/매도호가와 아무 관계 없는 값이라
  // 매수·매도가 번갈아 찍히는 **호가 바운스**(실제 테이프의 지배적인 모습)가 아예 없었고, 세력이
  // 사다리를 훑고 올라가는 모습도 안 보였다. 지금은 순서를 뒤집었다:
  //   ① 이번 체결의 **테이커 방향**을 먼저 뽑는다(국면 편향 + 주문 흐름의 자기상관)
  //   ② 매수면 그 시점 최우선 **매도호가**에, 매도면 최우선 **매수호가**에 찍는다(= 호가 바운스)
  //   ③ 수량이 클수록 사다리를 더 깊이 파고든다(시장충격)
  // 라벨은 이제 되짚은 추정이 아니라 **원인 그 자체**이고, 결과적으로 tick rule 과도 거의 일치한다
  // (걷는 폭이 스프레드보다 큰 대형 봉에서만 어긋난다).
  // ⚠ 그래도 라벨을 가격과 **독립적으로** 뽑아선 안 된다(2026-08-19 의 그 버그) — 여기선 방향이 가격을
  // 만들기 때문에 종속성이 유지된다. 새 체결 경로를 추가할 때 이 인과를 끊지 말 것.
  // 첫 프린트가 곧바로 다시 뽑으므로 이 초기값 자체는 쓰이지 않는다(쪼개진 주문이 아닐 때는 매 건 새로 뽑는다).
  let flowSide: 'buy' | 'sell' = Math.random() < step.buyProb ? 'buy' : 'sell';
  const half = MICRO_HALF_SPREAD * step.spreadMult; // 최우선호가의 half-spread(사다리 최상단과 같은 값)
  let mid = prevPx; // 호가 중간값 — 흐름이 밀고(시장충격) 목표 경로가 되돌린다(§ MICRO_MID_FOLLOW)
  // mid 가 목표 경로를 따라가는 속도를 **건수와 무관하게** 맞춘다 — 기준(MICRO_FOLLOW_REF건) 틱에서 건당
  // MICRO_MID_FOLLOW 이고, 건수가 적으면 건당 더 많이 따라간다. 안 그러면 체결이 1건뿐인 한산한 틱에서
  // 그 한 건이 목표의 35% 지점에 찍혀 차트가 공정가보다 늘 한 박자 늦는다.
  const follow = nTrades > 0 ? 1 - (1 - MICRO_MID_FOLLOW) ** (MICRO_FOLLOW_REF / nTrades) : 0;
  // ⑤ 주문 쪼개기(§ SLICE_CHANCE) — 지금 "쪼개진 주문"을 흘려보내는 중인지. 진행 중이면 방향과 수량이
  //    그 부모 주문에 묶인다(같은 사람이 같은 의도로 계속 내는 주문이라 방향·크기가 이어진다).
  let sliceLeft = 0;
  let sliceSize = 0;
  let sliceSide: 'buy' | 'sell' = 'buy';
  for (let i = 0; i < nTrades; i++) {
    const progress = (i + 1) / nTrades;
    const walk = prevPx + (ref - prevPx) * progress;
    // ① 테이커 방향 + ⑤ 주문 쪼개기 — 쪼개진 주문이 흐르는 중이면 방향·수량이 부모에 묶이고, 아니면
    //    새로 뽑는다(그때 낮은 확률로 새 부모 주문이 시작된다).
    // ⚠ 수량을 **가격보다 먼저** 뽑는다 — 큰 체결일수록 사다리를 깊이 파고들어 가격을 밀어낸다.
    //   개미 체결은 최우선호가 하나를 먹고 끝이라 가격이 거의 안 움직이고, 고래가 들어오면 여러 단계를
    //   관통해 봉에 꼬리가 남는다(예전엔 크기와 가격이 독립이라 20만개가 찍혀도 차트는 아무 일 없었다).
    let sz: number;
    if (sliceLeft > 0) {
      flowSide = sliceSide;
      sz = humanSize(sliceSize * (1 + (Math.random() - 0.5) * 2 * SLICE_JITTER), 0.05);
      sliceLeft--;
    } else {
      flowSide = Math.random() < step.buyProb ? 'buy' : 'sell';
      sz = orderSize(tradeMean);
      // ⚠ 쪼갤지 말지는 **뽑힌 수량과 무관하게** 정한다(§ SLICE_CHANCE) — 크기로 조건을 걸면 자식
      //   프린트의 주변분포가 큰 쪽으로 조건화돼 캔들 거래량이 조용히 늘어난다.
      if (Math.random() < SLICE_CHANCE) {
        sliceSide = flowSide;
        sliceSize = sz;
        sliceLeft = SLICE_MIN - 1 + Math.floor(Math.random() * SLICE_RAND);
      }
    }
    const dig = Math.sqrt(MOVE_SCALE) * Math.min(MICRO_DIG_MAX, MICRO_DIG * Math.max(0, Math.sqrt(sz / tradeMean) - 0.6)); // ③ 파고든 깊이(× 진폭)
    const dir = flowSide === 'buy' ? 1 : -1;
    // ③ 파고든 만큼 **mid 자체가 밀린다**(사다리가 소비됐다) — 그리고 목표 경로가 서서히 되돌린다.
    //    그래서 고래가 훑고 간 자리엔 꼬리가 남고, 같은 방향이 이어지는 동안엔 가격이 단조로 걸어간다.
    mid += (walk - mid) * follow + dir * dig * mid;
    // 호가 중간값도 유저 벽을 넘지 못한다 — 파고든 물량이 벽 너머로 mid 를 밀면 그 너머의 호가 바운스가 생긴다.
    if (wallBid != null && mid < wallBid) mid = wallBid;
    if (wallAsk != null && mid > wallAsk) mid = wallAsk;
    // ② 호가 바운스 — 매수는 매도호가에(mid 위), 매도는 매수호가에(mid 아래). 잔잔한 구간에선 두 가격
    //    사이를 딸깍딸깍 왕복하고, 한쪽 흐름이 몰리면 그 방향으로 계단처럼 걸어간다.
    let raw = mid * (1 + dir * half);
    // 스톱 헌팅 구간이면 군중 반대편으로 훅 찔린다(삼각 프로파일이라 꼬리가 뾰족하게 생긴다).
    if (huntRoll && i >= huntAt && i < huntAt + huntLen) {
      const shape = 1 - Math.abs((i - huntAt + 0.5) / huntLen - 0.5) * 1.2;
      raw *= 1 + huntDir * huntMag * Math.max(0.2, shape);
    }
    // 체결도 호가창과 같은 이유로 라운드 가격에 몰린다 — 실제 시장에서 체결은 "거기 걸려 있던 호가"
    // 가격에 일어나는데, 그 호가들이 위 humanQuotePrice 로 라운드 가격에 뭉쳐 있기 때문. 테이프만
    // 어중간한 값이면 호가창과 따로 노는 시장으로 보인다. 스냅 격자는 위 PRICE_GRIDS 의 가장 촘촘한
    // 격자(5틱)와 맞춘다. (예전엔 마지막 체결을 기준가에 강제했다 — 위 "마지막 체결을 맞추지 않는다" 참고)
    // ⚠⚠ **스냅은 호가 스프레드 안쪽에서만**(2026-09-23). 유효숫자 4자리 틱은 가격대에 따라 굵어서(19.55 면
    // 0.01 → 5틱 = 0.26%, 1.x 면 0.001 → 5틱 = 0.5%) 무조건 스냅하면 체결이 **최우선호가 바깥까지** 끌려가
    // 한산한 시장의 1분봉이 스프레드의 몇 배로 부풀었다(관심도 도입 후 prod 에서 드러남 — 공정가는 0.06% 움직이는데
    // 봉은 0.3~0.8%). 스냅 거리가 반 스프레드를 넘으면 그 격자는 포기하고 틱에만 맞춘다.
    const tapeStep = 5 * virtualTick(raw);
    const grid = Math.round(raw / tapeStep) * tapeStep;
    const snapped = Math.random() < 0.65 && Math.abs(grid - raw) <= half * raw ? grid : raw;
    let price = roundOx(snapped);
    // 벽 가격 이하(매수벽)/이상(매도벽)에 떨어진 체결: **벽 쪽으로 거래하려던 물량**(매수벽에 파는 쪽)은 유저 주문 몫이라 찍지 않고 흡수
    // 물량으로(§ 위 absorbedAtBid), 반대쪽(매수벽 앞에서 사는 쪽)은 벽 바로 위 한 틱의 호가를 산 것으로 찍는다. 벽에 붙은 시장은 반 스프레드가
    // 한 틱보다 좁아 사는 체결도 반올림으로 벽 가격에 떨어지는데, 그걸 흡수하면 사려던 물량까지 유저 매수가 받게 된다.
    if (wallBid != null && price <= wallBid) {
      if (flowSide === 'sell') {
        absorbedAtBid += sz;
        continue;
      }
      price = roundOx(wallBid + virtualTick(wallBid));
    }
    if (wallAsk != null && price >= wallAsk) {
      if (flowSide === 'buy') {
        absorbedAtAsk += sz;
        continue;
      }
      price = roundOx(wallAsk - virtualTick(wallAsk));
    }
    // 두 벽이 한 틱 안에 붙어 있으면 위 조정이 반대쪽 벽에 닿는다 — 그땐 찍을 자리가 없다.
    if ((wallBid != null && price <= wallBid) || (wallAsk != null && price >= wallAsk)) continue;
    if (printed === 0) open = price;
    printed++;
    close = price;
    high = Math.max(high, price);
    low = Math.min(low, price);

    volume += sz;
    if (flowSide === 'buy') buyVolume += sz;
    notionalSum += price * sz;

    // 라벨 = 원인(누가 호가를 때렸나) 그 자체. 강제된 가격이 없으므로 되짚을 건도 없다.
    const takerSide = flowSide;
    // ⚠ 틱 내부 체결 시각을 **그 틱의 10ms 창 안에** 고르게 편다. 예전엔 `now + i` 라 건수가 11 을
    // 넘기면 다음 틱의 시각(최소 +10ms)을 넘어서서 테이프 정렬이 틱 경계에서 뒤섞였다.
    tape.push({ price, size: sz, takerSide, createdAt: now + Math.round((i * (TICK_PRINT_SPAN_MS - 1)) / Math.max(1, nTrades - 1)) });
  }

  const next: BotState = step.next; // ⚠ 공정가(latent) 그대로 — 벽에 가둔 값(ref)을 넣으면 반사벽이 된다(§ 위 벽 문단)
  const bar = printed > 0 ? { open, high, low, close, volume, buy: buyVolume, sell: volume - buyVolume } : null;
  // 규칙 ①의 "지나간 범위" — 체결 범위에 새 공정가를 더한다(체결이 0건이면 공정가 한 점). 호가가 새 공정가를
  // 넘어 교차된 채 남지 않게 하는 것이 곧 역전 방지다. 버스트에서 사다리를 건너뛴 틱들의 범위·교체 속도도
  // 여기서 합친다(§ LadderDebt).
  const debt = opts.debt;
  const passLow = Math.min(low, ref, debt ? debt.passLow : Infinity);
  const passHigh = Math.max(high, ref, debt ? debt.passHigh : -Infinity);
  // ⚠⚠ 호가 교체도 **business time** 으로 흐른다(2026-09-23, § 관심도) — 확률은 "단위당 확률"을 이 틱의 교체
  // 속도(bookPace = h, 하한 있음)만큼 거듭제곱한다. 한산하면 호가창이 몇 초씩 그대로 있고 물량도 거의 안
  // 바뀌며, 거래가 몰리면 매 초 수십 줄이 바뀐다("관심도가 떨어지면 호가창 변하는 빈도·수량이 적게").
  // 예전엔 틱당 확률이라 사람이 보고 있으면(초당 1틱) 안 볼 때보다 호가가 5배 자주 바뀌었다.
  const pace = step.bookPace + (debt ? debt.pace : 0);
  if (opts.skipBook) {
    // 버스트의 중간 틱 — 사다리는 마지막 틱이 이 몫까지 합쳐 한 번에 만든다(§ LadderDebt).
    return { next, tape, book: prevBook, bar, notional: notionalSum, actor, debt: { passLow, passHigh, pace }, px: ref };
  }

  // ── 사다리는 매 틱 다시 태어나지 않는다 — 살아남은 주문 위에 새 호가를 얹는다(2026-09-08) ──────
  // ⚠⚠ 예전엔 매 틱 44개 레벨의 **가격과 물량을 전부 새로 뽑았다**(그 전엔 "spot_orders 전 행 DELETE +
  // 44행 INSERT" 였고, 사다리를 book_json 한 칸으로 옮겨 비용은 0 이 됐지만 **내용은 여전히 매 틱
  // 통째로 새것**이었다). 그래서 호가창을 1초마다 보면 44줄의 숫자가 전부 바뀌었다 — 실제 호가창은
  // 절대 그렇게 안 생긴다. 진짜 시장의 호가엔 성격이 다른 두 종류가 섞여 있다: 초 단위로 넣고 빼는
  // 마켓메이커(최우선호가 경쟁)와, 걸어두고 기다리는 지정가(깊은 자리 — 몇 분씩 그대로 앉아 있다).
  // 게다가 통째로 새로 깔면 **유저가 대량 체결로 파먹은 자리가 1초 뒤 감쪽같이 복구**돼서 시장충격이
  // 호가창에 전혀 남지 않았다(내가 벽을 먹었는데 다음 폴링에 벽이 그대로 있다).
  // 그래서 이전 사다리를 물려받아 세 규칙으로 굴린다 — 상태는 이미 매 틱 쓰던 `book_json` 하나뿐이라
  // **D1 읽기·쓰기 증가가 0** 이다(§6 "봇 경로에서 행을 남기는 설계를 피할 것"):
  //   ① 이번 틱에 가격이 지나간 자리의 호가는 **체결된 것**이므로 사라진다(매수는 저가 이상, 매도는 고가 이하)
  //   ② 남은 주문은 mid 에 가까울수록 잘 취소된다(§ QUOTE_CHURN_TOP — 최우선호가는 거의 매 틱 재호가되고
  //      멀리 걸어둔 주문은 인내심이 있다). 거친 국면일수록 전체적으로 더 자주 넣고 뺀다.
  //   ③ 사다리의 **슬롯마다** "그 자리에 이미 앉아 있는 주문"을 찾아 쓰고, 없는 자리에만 새로 깐다
  //      → 레벨 수와 총 유동성은 예전과 같은데(둘 다 실측 대조) 가격 간격만 불규칙해진다 — 어떤 자리는
  //      비고, 라운드 가격의 벽은 여러 틱 동안 같은 자리에 남는다(§ priceHash 로 벽 위치 자체도 고정).
  //      ⚠ "살아남은 주문을 먼저 다 앉히고 남은 자리에 새 호가"로 짜면 안 된다 — mid 쪽 생존자가 정원
  //      (22)을 먹어치워 **깊은 레벨이 아예 안 깔리고** 총 유동성이 실측 35% 빠졌다(§ placeQuote).
  // ⚠ 호가 역전은 여전히 **원천적으로** 불가능하다: 살아남는 매수는 전부 이번 틱 저가보다 아래
  //   (< low ≤ ref), 살아남는 매도는 전부 고가보다 위(> high ≥ ref)이고, 새 호가는 ref 기준 양쪽으로만
  //   깔린다(humanQuotePrice 의 floor/ceil 규칙). 즉 "체결된 자리는 사라진다"가 곧 역전 방지다.
  const book: BotBook = { owner: actor, bids: [], asks: [] };
  // 기준가 주변에 여러 단계로 유동성을 깐다. 스프레드는 타이트하게(최우선호가가 mid 에 바싹) 잡되 깊은
  // 레벨로 갈수록 벌어지며 대량 주문엔 슬리피지가 생긴다. 물량을 크게 깔아 유저 주문이 시원하게 체결되게 한다.
  // ⚠ 변동성이 높은 국면(패닉/과열)에선 spreadMult 로 호가가 벌어진다 — 실제 마켓메이커가 리스크를 피해
  // 물러나는 행동이라, 거친 구간에 시장가로 들어가면 슬리피지가 커진다.
  // ⚠ 가격은 humanQuotePrice 로 라운드 가격에 끌어당기고(가격 군집), 그 자리엔 물량을 몇 배로 얹는다
  // (심리적 벽). 같은 가격으로 두 레벨이 겹치면 mid 에서 한 틱씩 더 밀어 사다리 깊이를 유지한다 —
  // 겹친 채 두면 호가창에 보이는 단계 수가 줄어든다(loadSpotMarket 이 가격별로 SUM 하므로).
  const usedPrices: Record<'buy' | 'sell', Set<number>> = { buy: new Set(), sell: new Set() };
  // 사다리가 덮는 최대 거리(가장 깊은 레벨) — 이 밖으로 밀려난 옛 주문은 마켓메이커가 거둬 다시 깐다.
  const maxSpread = (SPREAD_BASE + (BOT_LEVELS_PER_SIDE - 1) * LEVEL_STEP + LEVEL_JITTER) * step.spreadMult;
  // 거친 국면일수록 호가를 전반적으로 더 자주 넣고 뺀다(마켓메이커가 리스크를 피해 물러났다 들어온다).
  const churnMult = clamp(step.spreadMult, 0.7, 2.2);
  // 교체 속도(pace)·지나간 범위(passLow/passHigh)는 위에서 버스트 몫까지 합쳐 정했다(§ LadderDebt).
  const perPace = (p: number) => 1 - (1 - Math.min(0.95, p)) ** pace;
  const resizeChance = perPace(QUOTE_RESIZE_CHANCE);
  // 새로 까는 호가의 두께 — 한산하면 얇고(대기 주문을 거는 사람이 적다) 붐비면 두껍다. 관심도의 완만한 함수.
  const liqMult = clamp(step.interest ** 0.3, 0.5, 1.7);
  /** 규칙 ①② — 이전 사다리에서 "아직 살아있는" 주문만 골라 남긴다(가격 우선순위 순서 유지). */
  const survivors = (side: 'buy' | 'sell'): BookLevel[] => {
    const out: BookLevel[] = [];
    for (const l of side === 'buy' ? prevBook.bids : prevBook.asks) {
      if (!(l.size > EPS) || !(l.price > 0)) continue;
      if (side === 'buy' ? l.price >= passLow : l.price <= passHigh) continue; // ① 가격이 지나갔다 = 체결됐다
      const dist = Math.abs(l.price / ref - 1) / maxSpread;
      if (!(dist <= 1)) continue; // 사다리 범위 밖(가격이 멀리 갔다) — 재호가 대상
      const churn = QUOTE_CHURN_DEEP + (QUOTE_CHURN_TOP - QUOTE_CHURN_DEEP) * (1 - dist);
      if (Math.random() < perPace(churn * churnMult)) continue; // ② 취소·재호가
      // 남아 있는 주문도 가끔 일부만 취소되거나 같은 자리에 물량이 더 붙는다(배수 평균 1 = 총량 보존).
      const size =
        Math.random() < resizeChance ? l.size * (1 + (Math.random() - 0.5) * 2 * QUOTE_RESIZE_RAND) : l.size;
      if (!(size > EPS)) continue;
      out.push({ price: l.price, size: Math.max(1, Math.round(size)) });
    }
    return out;
  };
  const resting: Record<'buy' | 'sell', BookLevel[]> = { buy: survivors('buy'), sell: survivors('sell') };
  // 슬롯 하나가 자기 것으로 인정하는 가격 폭(= 레벨 간격의 절반).
  // ⚠ 귀속 판정은 **지터를 뺀 슬롯 중심**(LEVEL_STEP 격자)으로 해야 한다 — 목표가에는 매 틱 0~LEVEL_JITTER
  // 의 지터가 실려서, 그 값을 중심으로 잡으면 인접 슬롯 사이에 최대 간격의 73%짜리 **틈**이 생기고 그 틈에
  // 떨어진 살아있는 주문이 통째로 버려진다(실측: 지속 33% → 8%, 레벨 22 → 16.6).
  const slotBand = LEVEL_HALF_STEP * step.spreadMult * ref;
  /** 규칙 ③ — 이 슬롯 자리에 **이미 앉아 있는 주문**이 있으면 그대로 쓴다(새로 깔지 않는다). */
  const claimResting = (side: 'buy' | 'sell', level: number): boolean => {
    // 이 슬롯이 가져갈 |가격 − ref| 구간. 최우선호가 슬롯은 안쪽이 열려 있고(더 타이트한 주문도 여기 귀속),
    // 가장 깊은 슬롯은 바깥이 열려 있다(사다리 끝 바깥의 잔여 주문까지 흡수 — 이미 maxSpread 로 걸렀다).
    const center = (SPREAD_BASE + level * LEVEL_STEP + LEVEL_JITTER / 2) * step.spreadMult * ref;
    const lo = level === 0 ? 0 : center - slotBand;
    const hi = level === BOT_LEVELS_PER_SIDE - 1 ? Infinity : center + slotBand;
    const pool = resting[side];
    for (let i = 0; i < pool.length; i++) {
      const l = pool[i];
      const d = Math.abs(l.price - ref);
      if (d < lo || d > hi) continue;
      pool.splice(i, 1);
      if (usedPrices[side].has(l.price)) return false; // 앞 슬롯이 이미 쓴 가격(있을 수 없지만 방어)
      usedPrices[side].add(l.price);
      (side === 'buy' ? book.bids : book.asks).push(l);
      return true;
    }
    return false;
  };
  // ⚠ 겹칠 땐 **mid 에서 한 틱씩 더 멀리** 민다(예전엔 원래 목표가로 되돌렸다). 유효숫자 4자리 틱은
  // 가격대에 따라 굵어서(1.05 근처면 0.001) 레벨 간 목표 간격이 한 틱보다 좁아질 수 있고, 그러면
  // 되돌린 목표가도 이미 쓴 가격이라 사다리가 몇 단계로 뭉개진다.
  const placeQuote = (side: 'buy' | 'sell', target: number, level: number) => {
    const dst = side === 'buy' ? book.bids : book.asks;
    if (dst.length >= BOT_LEVELS_PER_SIDE) return;
    const depth = level / (BOT_LEVELS_PER_SIDE - 1);
    const q = humanQuotePrice(target, side, depth);
    let price = q.price;
    let sizeMult = q.sizeMult;
    if (usedPrices[side].has(price)) {
      const dir = side === 'buy' ? -1 : 1;
      let p = price;
      while (usedPrices[side].has(p) && p > 0) p = roundOx(p + dir * virtualTick(p));
      if (!(p > 0)) return; // 매수 사다리가 0 아래로 갈 정도면 그 레벨은 그냥 생략
      price = p;
      sizeMult = 1;
    }
    usedPrices[side].add(price);
    // ⚠ 물량에 **국면별 깊이 배수**를 건다(2026-08-12) — 예전엔 양쪽이 항상 같은 두께라, 패닉이든
    // 광기든 호가창은 똑같이 생겼고 심리는 가격에서만 보였다. 지금은 공포장이면 매수벽이 걷히고
    // (시장가 매도가 훨씬 깊게 파고든다) 매도벽이 쌓인다 — 탐욕장은 반대.
    const depthMult = side === 'buy' ? step.bidDepthMult : step.askDepthMult;
    // ⚠ 한 가격대의 물량은 "그 자리에 걸린 **여러 주문의 합**"이다(호가창은 가격별 SUM 만 보여준다).
    // 그래서 1~3명이 각자 계층 분포(orderSize)에서 뽑은 수량을 합친다 — 어떤 자리는 개미 하나뿐이라
    // 얇고(수백 개) 어떤 자리는 세력이 껴서 두껍다(수만~수십만). 예전엔 전 레벨이 2,000~10,000 균등이라
    // 호가창이 어디를 봐도 같은 자릿수였고, 시장가가 어느 구간을 지나든 저항이 똑같았다.
    // 깊은 레벨일수록 대기 물량이 두껍다(depthTilt) — 평균이 1 이라 **총 유동성은 예전과 같다**.
    const depthTilt = 0.6 + 0.8 * depth;
    const orders = 1 + Math.floor(Math.random() * 3);
    let size = 0;
    for (let i = 0; i < orders; i++) size += orderSize((BOOK_LEVEL_MEAN * sizeMult * depthMult * depthTilt * liqMult) / orders);
    dst.push({ price, size });
  };
  // 1차 — 슬롯마다 살아있는 주문을 배정한다. ⚠⚠ 새 호가보다 **먼저** 해야 한다: 라운드 가격 격자가
  // 고정돼 있어서(§ priceHash) 새 호가가 살아있는 주문과 같은 가격에 내려앉기 쉽고, 순서를 섞으면 그
  // 주문이 "이미 쓴 가격"으로 밀려 통째로 버려진다(실측: 틱당 생존 19.8 중 13.4 가 그렇게 사라져
  // 지속률이 33% → 7% 로 주저앉았다).
  const filled: Record<'buy' | 'sell', boolean[]> = { buy: [], sell: [] };
  for (let level = 0; level < BOT_LEVELS_PER_SIDE; level++) {
    filled.buy[level] = claimResting('buy', level);
    filled.sell[level] = claimResting('sell', level);
  }
  // 2차 — 빈 자리에만 새 호가를 깐다.
  for (let level = 0; level < BOT_LEVELS_PER_SIDE; level++) {
    const spread = (SPREAD_BASE + level * LEVEL_STEP + Math.random() * LEVEL_JITTER) * step.spreadMult;
    if (!filled.buy[level]) placeQuote('buy', ref * (1 - spread), level);
    if (!filled.sell[level]) placeQuote('sell', ref * (1 + spread), level);
  }
  // 유저 벽에 눌렸으면(press) 그 벽 가격에 봇 호가를 얹는다 — 아래 sweep 이 유저 벽을 그 가격에 소비.
  // 물량은 **벽 크기에 비례**한다(wallAbsorbSize) — 고정 크기면 큰 벽을 영원히 못 뚫는다.
  // ⚠ 그리고 **이 틱이 흘려보낸 시장 시간에 비례**한다 — 한산한 시장은 벽을 천천히 갉고, 거래가 몰리면 빨리 뚫는다.
  // ⚠ 이번 틱에 벽에 닿아 찍지 않은 체결 물량(absorbedAt*)도 여기에 얹는다 — 눌리지 않았어도 벽에 닿은 만큼은 유저가 받는다.
  // ⚠ 두 조건에서만 낸다: (1) 봇 자기 호가와 교차하지 않을 때(벽이 실제로 최우선일 때 — 아니면 시장가로 봇 매수·매도를 오가는
  //    공짜 차익이 생긴다), (2) 그 가격의 유저 주문이 **지금 체결될 수 있을 때**(재체결 간격 § PARTIAL_FILL_COOLDOWN_MS). (2)가 없으면
  //    간격을 기다리는 동안 호가창에 "0.7 매도 물량"이 보이는데 내 0.7 매수는 안 채워지는 모습이 된다 — 그동안의 흐름은 그냥 사라진다.
  // ⚠⚠ **deep** — 공정가가 벽 너머로 반 스프레드보다 멀리 가 있으면(2026-10-28) 그 벽은 시장보다 비싼 매수(싼 매도)다. 그땐 갉지 않고
  //    **벽 전부**를 받아간다(실거래소라면 모두가 그 매수에 던진다) — 벽이 사라지면 다음 틱부터 가격이 공정가로 가고, 벽에 체결된
  //    쪽이 그 차이(역선택)를 진다. 예전처럼 공정가를 벽에 붙여 두면 벽 체결엔 역선택이 없어 벽 왕복이 공짜 돈이었다(§ 위 벽 문단).
  //    ⚠ 재체결 간격(readyAt)은 그대로 지킨다 — 그동안(최대 5초)은 가격이 벽에 붙어 있다.
  const bite = clamp(step.h, 0.15, 3);
  const deepBid = press === 'down' && wallBid != null && latent < wallBid * (1 - half);
  const deepAsk = press === 'up' && wallAsk != null && latent > wallAsk * (1 + half);
  const sellToBid =
    (press === 'down' ? (deepBid ? wallBidSize : wallAbsorbSize(wallBidSize, step.next.regime, step.next.sentiment) * bite) : 0) +
    absorbedAtBid;
  const buyFromAsk =
    (press === 'up' ? (deepAsk ? wallAskSize : wallAbsorbSize(wallAskSize, step.next.regime, step.next.sentiment) * bite) : 0) +
    absorbedAtAsk;
  const botBestBid = book.bids.reduce((m, l) => Math.max(m, l.price), -Infinity);
  const botBestAsk = book.asks.reduce((m, l) => Math.min(m, l.price), Infinity);
  if (wallBid != null && sellToBid >= 1 && wallBidReady <= now && botBestBid < wallBid) {
    book.asks.push({ price: wallBid, size: Math.round(sellToBid) });
  }
  if (wallAsk != null && buyFromAsk >= 1 && wallAskReady <= now && botBestAsk > wallAsk) {
    book.bids.push({ price: wallAsk, size: Math.round(buyFromAsk) });
  }
  // 가격 우선순위대로 정렬해 둔다 — 매칭(makerLevels)도 호가창 표시도 이 순서를 그대로 쓴다.
  book.bids.sort((a, b) => b.price - a.price);
  book.asks.sort((a, b) => a.price - b.price);
  return { next, tape, book, bar, notional: notionalSum, actor, debt: null, px: ref };
}

// 봇 심리 상태 행 ↔ BotState 변환. 컬럼이 전부 DEFAULT 를 갖고 있어 기존 행/신규 행 모두 안전하게
// 읽히고, 값이 비었거나(anchor=0=미초기화) 알 수 없는 regime 이면 안전한 기본값으로 떨어진다.
const BOT_STATE_COLS =
  'last_run, ref_price, drift, vol, sentiment, anchor, regime, regime_ticks, peak, trough, book_json, book_version, tape_json, live_json, pack_json, pend_notional, pend_rows, pend_ticks, interest, hype, fair';
const REGIMES: readonly Regime[] = ['calm', 'rally', 'euphoria', 'pullback', 'panic', 'capitulation'];

/** 봇이 읽는 한 행 = 상장·상폐 칸(§ _coins.ts) + 봇 상태. */
const BOT_ROW_SQL = `SELECT ${COIN_COLS}, ${BOT_STATE_COLS} FROM spot_bot_state`;
interface BotStateRow extends CoinRow {
  last_run: number;
  ref_price: number;
  drift: number;
  vol: number;
  sentiment: number;
  anchor: number;
  regime: string;
  regime_ticks: number;
  peak: number;   // 최근 고점 기억(0=미초기화 → 현재가로 시작)
  trough: number; // 최근 저점 기억(0=미초기화)
  book_json: string | null; // 봇 호가 사다리(§ BotBook) — 게이트에 막힌 폴링도 이 값으로 호가창을 그린다
  book_version: number;     // 사다리 낙관적 동시성 — 커밋 가드에도 쓴다(§ runBotTicks 커밋 = 선점)
  tape_json: string | null; // 봇 합성 체결 링 버퍼(§ 봇 합성 체결 테이프) — 틱이 이어받아 append 한다
  live_json: string | null; // 진행 중(안 닫힌) 캔들 버킷들(§ live_json) — 닫힐 때만 spot_candles 로 넘어간다
  pack_json: string | null; // 닫혔지만 아직 테이블로 안 넘어간 1분봉들(§ 닫힌 1분봉 묶음) — 그 시간이 끝나면 한 행으로 넘어간다
  pend_notional: number;    // 아직 봇 수수료 카운터에 안 넘긴 합성체결 명목금액
  pend_rows: number;        // 아직 usage_meter 에 안 넘긴 예상 쓰기 행 수
  pend_ticks: number;       // 마지막 정산 이후 돈 틱 수
  interest: number;         // 관심도(§ 관심도, 0=미초기화)
  hype: number;             // 화제성(느린 관심, 0=미초기화)
  fair: number;             // 반올림 전 공정가(§ BotState.ref, 0=미초기화)
}

function toBotState(row: BotStateRow): BotState {
  // ⚠⚠ 공정가(fair)는 ref_price(체결 가능한 가격)와 **달라도 된다**(2026-10-28) — 유저 벽이 체결 가격을 가두는 동안 공정가는 벽
  // 너머로 흐른다(§ simulateTick 벽 문단). 예전엔 "ref_price 가 fair 의 반올림일 때만" 이어 썼는데(유저 체결이 ref_price 만 바꿨기
  // 때문), 그 검사가 있으면 벽에 가둔 틱마다 공정가가 벽 가격으로 되돌아가 반사벽이 그대로 남는다. 그래서 유저 체결이 ref_price 를
  // 옮길 때 **fair 도 같은 비율로** 옮기게 했다(§ USER_IMPACT_SQL) — 시장충격은 둘 다에 남고, 벽 너머의 차이는 보존된다.
  // 둘이 두 배 넘게 어긋나는 건 어떤 경로로도 나올 수 없는 값이라(옛 행·버그) 그때만 ref_price 에서 다시 시작한다.
  const ref = row.ref_price;
  const fair = row.fair ?? 0;
  const start = fair > 0 && fair < ref * 2 && fair > ref / 2 ? fair : ref;
  return {
    ref: start,
    drift: row.drift ?? 0,
    vol: row.vol > 0 ? row.vol : 1,
    sentiment: row.sentiment ?? 0,
    anchor: row.anchor ?? 0,
    regime: REGIMES.includes(row.regime as Regime) ? (row.regime as Regime) : 'calm',
    regimeTicks: row.regime_ticks ?? 0,
    peak: row.peak ?? 0,
    trough: row.trough ?? 0,
    interest: row.interest ?? 0,
    hype: row.hype ?? 0,
  };
}

/** 봇 정산 주기 — 봇 수수료 카운터·예산 계량기를 **모았다가 한 번에** 넘긴다(§ pend_* 컬럼).
 * 틱마다 쓰면 그 둘만으로 봇 틱이 3행이 된다(상태 1 + 카운터 1 + 계량기 1). 값 자체는 상태 행에
 * 누적되므로(어차피 매번 쓰는 그 1행) **총액은 정확하고 반영이 늦을 뿐**이다.
 * ⚠ 정산 한 번이 3행(계량기 1 + 봇 2명 카운터)이라 주기가 곧 비용이다(2026-11-20). 예전 120틱(cron 만 돌 때 10분)은 코인당
 * 하루 144번 = 432행으로 **아무도 없는 날 쓰기의 9%** 였다. 지금은 둘 중 먼저 닿는 쪽:
 *   · 쌓인 행이 `BOT_ACCRUAL_ROWS` — 누가 보고 있을 때(초당 1행) ≈ 4분. 계량기가 늦는 몫은 코인당 이만큼이 상한이다
 *     (차단선은 수만 행 단위고 계량기 캐시가 이미 60초 낡으니 무해하다).
 *   · 돈 틱이 `BOT_ACCRUAL_TICKS` — cron 만 돌 때 2시간(코인당 하루 12번 = 36행).
 * 늦게 반영되는 건 랭킹의 "봇 수수료 수익" 표시와 계량기뿐이다. */
const BOT_ACCRUAL_TICKS = 1440;
const BOT_ACCRUAL_ROWS = 240;

/** 봇 한 커밋이 D1 에 남기는 행 수(예산 계량용 보수적 추정, § _budget.ts 과금 모델).
 * ⚠ 단위가 "틱"이 아니라 "커밋"이다 — 버스트는 틱을 몇 개 돌든 상태 행을 한 번만 쓴다. */
const ROWS_PER_BOT_COMMIT = 1; // 상태 행 UPDATE(사다리·테이프·진행중 캔들·누적분이 전부 여기 들어있다)
const ROWS_PER_CANDLE_FLUSH = 2; // 닫힌 버킷(1h·1d)이나 1분봉 묶음 한 시간치를 넘길 때 — 새 행이면 행 1 + PK 인덱스 1
const ROWS_PER_BOT_ACCRUAL = 4; // 정산 시 usage_meter 1 + 봇 2명 카운터 2 (+여유 1)

/**
 * 봇 틱 N 회를 **메모리에서 이어 돌리고 결과를 단일 batch 로 한 번만 커밋**한다(2026-08-14).
 *
 * 예전엔 틱마다 (벽 조회 + 상태/캔들 batch + 봇 카운터 SELECT + 대기 지정가 sweep) = D1 쿼리 ~14개가
 * 나갔다. 그래서 cron 1회(24틱)가 ~400쿼리 — Workers **무료 플랜의 invocation당 D1 쿼리 한도 50** 을
 * 8배 초과였고, 쓰기도 틱당 6행이라 전체 쓰기의 63%를 봇이 만들었다.
 *
 * 지금은 틱 수와 무관하게 **읽기 2회(상태·벽) + 쓰기 batch 1회 + sweep 1회**다. 그 결과:
 *   · invocation 쿼리 수가 틱 수에 비례하지 않는다 → 무료 한도 안에 들어온다
 *   · 가격 경로의 촘촘함(품질)과 D1 비용이 분리된다 → 틱을 더 돌려도 공짜다
 *   · 반환한 가격 경로(path)로 트리거를 여러 지점에서 평가할 수 있다(cron 이 이걸 쓴다)
 *
 * ⚠ 벽(유저 지정가)은 이 실행 동안 바뀔 수 없으므로 한 번만 읽어 전 틱이 공유한다. 어느 호가가
 * 그 틱의 "벽"인지는 기준가에 따라 달라지므로 판정 자체는 simulateTick 이 매 틱 다시 한다.
 * ⚠ 체결 시각은 절대 과거로 소급하지 않는다(마감된 봉이 변하던 버그) — 각 틱의 시각은 그 틱을 실제로
 * 실행하는 시점(단조 증가)이고, `TICK_SPACING_MS` 는 틱 내부 체결끼리 겹치지 않게 하는 최소 간격이다.
 *
 * ⚠⚠ **CPU 가 진짜 한도다(2026-10-01).** 쿼리·쓰기는 틱 수와 무관해졌지만 무료 플랜은 invocation당 CPU 10ms 이고,
 * cron 은 "한가한 머신"에서 돌아 거의 매번 콜드 isolate(JIT 전)라 같은 계산이 몇 배 비싸다. 그래서 두 가지를
 * 하지 않는다: ① 중간 틱의 사다리 재구성(§ LadderDebt — 마지막 틱만 만든다) ② 테이프 700건 전체 풀기·다시 쓰기
 * (§ appendTape — 새 체결만 문자열 끝에 붙인다). 새 계산을 틱 루프에 넣을 땐 "콜드 isolate 에서 × 24틱"으로 셀 것.
 * `wantCtx=false`(cron) 면 호출자가 안 쓰는 체결 목록 꼬리를 풀지 않는다.
 */
async function runBotTicks(
  env: Env,
  pair: string,
  row: BotStateRow, // ⚠ 거래 중인 코인의 행만(§ _coins.ts isOpenCoin) — 호출자가 확인한다. 행이 없는 코인은 없다(여기서 만들지 않는다)
  ticks: number,
  wantCtx = true,
  preloaded?: PendingLite[], // 호출자가 이미 읽은 이 페어의 대기 주문(§ runMarketMakerBursts·runMarketMakerWith) — 있으면 다시 안 읽는다
): Promise<BotTicksOut> {
  if (ticks <= 0) return { path: [], ctx: unknownCtx(), committed: false, tablesFresh: false, touched: false };
  // 이 실행이 "선점"한 시점 = 우리가 읽은 상태 행. 커밋이 이 값을 가드로 써서, 그 사이 다른 요청이
  // 커밋했으면(값이 바뀌었으면) 이번 틱을 조용히 버린다(§ 커밋 = 선점).
  // ⚠⚠ last_run 만이 아니라 **기준가·사다리 버전까지** 본다(2026-10-01). 유저 체결은 last_run 을 안 건드리고 ref_price·
  // anchor·사다리(book_version+1)만 바꾸므로, last_run 가드만으로는 "체결 전에 읽어 계산한 봇 틱"이 그 체결 뒤에 커밋돼
  // 유저가 옮긴 가격과 먹은 호가를 옛 값으로 되돌렸다 — 방금 산 물량이 호가창에 되살아나고 시장충격이 지워진다(감사).
  const guard: BotCommitGuard = {
    lastRun: row.last_run,
    ref: row.ref_price,
    version: row.book_version,
    tapeLen: row.tape_json?.length ?? 0, // ⚠ 테이프는 ASCII(숫자·괄호·쉼표)라 JS length = SQLite length()
  };
  // ⚠ 이 한 번의 조회가 **셋을 먹여 살린다**(2026-08-26): 벽 판정 · 아래 sweep · 호출자의 호가창 표시.
  // 예전엔 셋이 각자 `pending_orders WHERE symbol=?` 를 읽어 `?tick=` 요청 하나가 같은 테이블을 세 번
  // 스캔했다. 집계(GROUP BY)를 메모리로 옮겨도 **읽는 행 수는 같다** — SQLite 는 집계하려고 어차피
  // 그 행들을 다 훑기 때문(§6 과금 모델). 즉 순수하게 쿼리 2개와 스캔 2번이 사라진다.
  const pendings =
    preloaded ??
    (
      await env.DB.prepare(
        'SELECT id, user_id, side, limit_price AS price, size, reduce_only, last_fill_at FROM pending_orders WHERE symbol=?',
      )
        .bind(pair)
        .all<PendingLite>()
    ).results;
  const wallRows = wallsOf(pendings);

  let state = toBotState(row);
  // 이 실행이 새로 찍은 체결만 모은다 — 기존 테이프는 풀지 않고 커밋 때 문자열 끝에 붙인다(§ appendTape).
  const fresh: TapeTrade[] = [];
  const live = parseLive(row.live_json);
  // ⚠ 이전 사다리를 읽어 첫 틱에 물려준다(2026-09-08) — 봇 호가는 매 틱 새로 태어나는 게 아니라
  // **살아남은 주문 위에 새 호가가 얹히기** 때문이다(§ simulateTick keepResting). 이 값에는 그 사이
  // 유저 체결이 파먹은 자리(bookWriteStmt)가 반영돼 있어서, 시장충격이 호가창에 그대로 남는다.
  // 추가 읽기는 없다 — `book_json` 은 어차피 이 행에서 같이 읽어온 컬럼이다(§ BOT_STATE_COLS).
  let carried: BotBook = parseBook(row.book_json);
  let book: BotBook | null = null;
  let debt: LadderDebt | null = null; // 사다리를 건너뛴 중간 틱들의 몫(§ LadderDebt) — 마지막 틱이 갚는다
  let px = state.ref; // 마지막 틱 뒤의 체결 가능한 가격(벽 안) — D1 ref_price 로 커밋한다(§ TickResult.px)
  let notional = 0;
  const closed: { code: string; bar: LiveBar }[] = [];
  const path: number[] = []; // 이 실행이 지나온 기준가들 — 트리거를 여러 지점에서 평가하는 데 쓴다
  // ⚠ 틱 시각의 출발점은 0 이 아니라 **테이프의 마지막 체결 시각**이다(2026-09-07). 버스트는 틱을 몇 개
  // 돌든 실제로는 몇 ms 밖에 안 걸리므로 `prevTs + TICK_SPACING_MS` 로 앞당겨 찍는데(과거로 소급하면
  // 마감된 봉이 변한다), 그러면 12틱 버스트의 마지막 체결이 벽시계보다 ~120ms 앞에 놓인다. 그 직후
  // 들어온 폴링이 `Date.now()` 에서 다시 시작하면 그 구간이 **테이프에서 시각 역행**으로 남는다
  // (prod 실측 700건 중 14건 — 목록 순서가 어긋나고 클라의 새 체결 식별(dripTrades)이 몇 건을 놓친다).
  // 마지막 체결 시각에서 이어 붙이면 전역 단조가 보장된다. ⚠ 미래로 폭주하지 않게 상한을 둔다 —
  // 어떤 이유로든 먼 미래 시각이 한 번 들어오면 그 뒤 모든 틱이 거기에 묶여버린다.
  let prevTs = Math.min(tapeTail(row.tape_json, 1)[0]?.createdAt ?? 0, Date.now() + TS_SEED_MAX_AHEAD_MS);
  let lastTs = Date.now();
  // ⚠⚠ 이 실행이 따라잡을 **벽시계 시간**(2026-09-23, § 관심도). 틱 하나가 덮는 초 = 경과 ÷ 틱 수 — 폴링은
  // ~1초 1틱, cron 은 ~60초를 12틱(5초씩)으로. 틱 시각(ts)은 여전히 10ms 간격으로 앞당겨 찍지만(과거로
  // 소급하면 마감된 봉이 변한다), 시장이 "얼마나 흘렀나"는 이 값이 정한다 — 그래서 보고 있든 아니든 벽시계
  // 기준으로 같은 시장이 된다(예전엔 폴링이 cron 보다 5배 빨리 돌았다).
  // 처음 도는 페어(last_run=0)는 기준 간격으로, 봇이 오래 멈췄다 돌아온 경우는 ELAPSED_MAX_MS 까지만 따라잡는다.
  const elapsedMs = guard.lastRun > 0 ? clamp(Date.now() - guard.lastRun, 0, ELAPSED_MAX_MS) : ticks * TICK_REF_SEC * 1000;
  const dtSec = elapsedMs / 1000 / ticks;
  for (let i = 0; i < ticks; i++) {
    const ts = Math.max(Date.now(), prevTs + TICK_SPACING_MS);
    prevTs = ts;
    lastTs = ts;
    // 사다리는 마지막 틱만 만든다(§ LadderDebt) — 중간 틱은 `carried`(첫 틱이 받은 D1 사다리)를 그대로 둔 채 몫만 넘긴다.
    // 테이프도 빈 배열을 넘겨 이번 틱 체결만 받는다(§ appendTape).
    const lastTick = i === ticks - 1;
    const r = simulateTick(state, [], carried, wallRows, ts, dtSec, { skipBook: !lastTick, debt });
    state = r.next;
    for (const t of r.tape) fresh.push(t);
    debt = r.debt;
    if (lastTick) {
      carried = r.book;
      book = r.book;
    }
    notional += r.notional;
    if (r.bar) closed.push(...accrueLive(live, r.bar, ts)); // 체결이 없던 틱은 캔들을 건드리지 않는다
    px = r.px;
    path.push(roundOx(r.px)); // 트리거는 D1 의 ref_price 와 같은 반올림 값(체결 가능한 가격 — 벽 안)으로 판정한다
  }
  if (!book) return { path, ctx: { ...unknownCtx(), pendings }, committed: false, tablesFresh: false, touched: false };

  const stmts: D1PreparedStatement[] = [];
  // 닫힌 버킷을 넘긴다(진행 중 버킷은 아래 상태 행에 그대로 남아 조회 때 병합된다).
  // ⚠ **1분봉은 행으로 넘기지 않는다**(2026-11-20, § 닫힌 1분봉 묶음) — 상태 행의 대기 묶음에 붙여 두고, 그 시간이 끝났을 때만
  // 한 시간치를 한 행으로 넘긴다. 1h·1d 는 예전 그대로 닫힐 때 한 행.
  const closedMinutes: LiveBar[] = [];
  let flushed = 0;
  for (const c of closed) {
    if (c.code === PACK_SRC) closedMinutes.push(c.bar);
    else {
      stmts.push(candleFlushStmt(env, pair, c.code, c.bar, guard));
      flushed++;
    }
  }
  const pack = advancePack(row.pack_json, closedMinutes, live[PACK_SRC]?.b ?? lastTs);
  for (const g of pack.flush) stmts.push(packFlushStmt(env, pair, g.bucket, g.bars, guard));
  flushed += pack.flush.length;
  if (pack.flush.length) {
    // 한 시간이 묶여 넘어가는 김에 보관 기간(§ RETAIN_1M_MS)이 지난 1분봉을 지운다 — 묶음 한 행(그 시간치) + 그 시간에 유저 체결이 남긴
    // 1분 행(많아야 60). 멱등이라 커밋 가드가 필요 없다(경합에서 진 쪽이 지워도 같은 결과). 옛 1분 행(PACK_START_MS 앞)은 건드리지 않는다.
    const cut = retainFloor(lastTs);
    stmts.push(env.DB.prepare('DELETE FROM spot_candle_packs WHERE pair = ? AND interval = ? AND bucket < ?').bind(pair, PACK_SRC, cut));
    if (cut > PACK_START_MS) {
      stmts.push(
        env.DB.prepare('DELETE FROM spot_candles WHERE pair = ? AND interval = ? AND bucket >= ? AND bucket < ?').bind(pair, PACK_SRC, PACK_START_MS, cut),
      );
    }
    flushed += 2; // 계량 어림(묶음 행 1 = 쓰기 2)
  }

  let pendNotional = (row.pend_notional ?? 0) + notional;
  let pendRows = (row.pend_rows ?? 0) + ROWS_PER_BOT_COMMIT + flushed * ROWS_PER_CANDLE_FLUSH;
  let pendTicks = (row.pend_ticks ?? 0) + ticks;
  if (pendTicks >= BOT_ACCRUAL_TICKS || pendRows >= BOT_ACCRUAL_ROWS) {
    pendRows += ROWS_PER_BOT_ACCRUAL;
    stmts.push(meterStmt(env, pendRows));
    // 봇도 수수료를 낸다(§ 봇도 거래 수수료를 낸다). ⚠ 명목금액은 두 봇에 **균등 분배** 한다 — 틱마다
    // 랜덤 액터에게 몰아주면 누적 거래대금이 한쪽으로 쏠려 두 봇의 VIP 요율이 갈린다(예전에 synthMaker
    // 가 1번 봇 하드코딩이라 700배까지 벌어진 적이 있다). 재고/현금 정산은 없다(botSide=null) —
    // 합성 체결은 봇↔봇이라 같은 계정 안에서 상계되고 수수료만 실제로 나간다.
    const share = pendNotional / BOT_USER_IDS.length;
    stmts.push(
      ...(await botFillStmts(env, pair, new Map(BOT_USER_IDS.map((id) => [id, { notional: share, size: 0 }])), null, lastTs)),
    );
    pendNotional = 0;
    pendRows = 0;
    pendTicks = 0;
  }
  // 보존 기간을 넘긴 옛 체결 정리(같은 batch — 왕복 추가 없음). 봇 체결이 테이프로 옮겨간 뒤로는
  // **유저 체결만** 남으므로 지울 게 거의 없다 — 그래도 남겨두는 이유는 이 테이블이 다시 무한히 자라지
  // 않게 하는 보험이다(§ 봇이 만드는 행은 쌓이면 안 된다).
  if (Math.random() < TRADE_PRUNE_CHANCE) {
    stmts.push(
      env.DB.prepare('DELETE FROM spot_trades WHERE pair = ? AND created_at < ?').bind(pair, lastTs - TRADE_RETENTION_MS),
    );
  }
  // 심리 상태 + 사다리 + 체결 테이프 + **진행 중 캔들 + 미정산 누적분**을 한 문장으로. 전부 "매 틱
  // 통째로 교체되는 스냅샷"이라 한 행에 담는 게 맞다(§ BotBook, § 봇 합성 체결 테이프, § live_json).
  // 그래서 **봇 커밋 하나의 쓰기 비용이 이 1행**이다. book_version 을 올려 이 순간 진행 중이던
  // 소비(bookWriteStmt)가 옛 사다리로 덮어쓰지 못하게 한다. last_run 도 여기서 함께 찍는다(직후 폴링이
  // 곧바로 겹쳐 requote 하지 않게 — 예전엔 버스트가 이걸 위해 UPDATE 를 한 번 더 날렸다).
  // ⚠⚠ **커밋이 곧 선점이다**(2026-08-20, D1 쓰기 다이어트). 예전엔 게이트를 통과한 직후 `last_run` 만
  // 찍는 **선점(claim) UPDATE 를 따로** 날려 동시 폴링의 중복 requote 를 막았다 — 그게 틱당 쓰기 1행
  // 추가였고, prod 실측 **하루 4,688행 = 전체 쓰기의 19%** 였다(같은 행을 1초에 두 번 쓴 셈).
  // 틱 계산은 순수 함수(simulateTick)라 **쓰기 직전에 판정해도 똑같이 막힌다**: 겹친 두 요청이 같은
  // 상태에서 각자 계산하고, 먼저 커밋한 쪽만 이 `last_run` 가드를 통과한다(진 쪽은 0행 → 아래에서
  // 폐기). 진 쪽이 버린 틱은 이긴 쪽이 같은 시작 상태에서 만든 틱으로 대체되므로 잃는 것도 없다.
  // ⚠ 같은 가드를 위 캔들 flush 에도 걸었다 — batch 는 0행 UPDATE 를 실패로 보지 않으므로(§4) 가드를
  // 커밋에만 달면 경합에서 진 쪽의 캔들만 반영돼 그 봉의 거래량이 부푼다(volume 은 누적이라 멱등이 아니고,
  // 1h/1d 버킷은 그 오차가 영구히 남는다).
  // ⚠ 반대로 **계량기(meterStmt)·봇 수수료(botFillStmts)·보존기간 DELETE 는 일부러 가드를 걸지 않았다** —
  //   · 계량기·봇 수수료: 진 쪽이 더한 만큼 **과대 계상**된다(진 쪽의 pend_* 리셋은 커밋되지 않으므로
  //     같은 몫이 나중에 한 번 더 계량된다). 예산 계량은 과소평가만 위험하고 과대평가는 안전한 방향이며,
  //     확률도 "경합 × 120틱마다 1회" 라 무시할 수준이다. 가드를 붙이면 문장이 복잡해지는 값이 아니다.
  //   · DELETE: 같은 조건을 두 번 실행해도 결과가 같다(멱등).
  const tapeJson = appendTape(row.tape_json, fresh);
  stmts.push(
    env.DB.prepare(
      'UPDATE spot_bot_state SET last_run=?, ref_price=?, drift=?, vol=?, sentiment=?, anchor=?, regime=?, regime_ticks=?, peak=?, trough=?, book_json=?, tape_json=?, live_json=?, pack_json=?, pend_notional=?, pend_rows=?, pend_ticks=?, interest=?, hype=?, fair=?, book_version=book_version+1 WHERE id=? AND last_run=? AND ref_price=? AND book_version=? AND COALESCE(length(tape_json),0)=?',
    ).bind(
      lastTs,
      roundOx(px), // 바깥(체결가·마크·트리거)은 틱 격자 위의 **벽 안** 값만 본다(§ BotState.ref, TickResult.px)
      state.drift,
      state.vol,
      state.sentiment,
      state.anchor,
      state.regime,
      state.regimeTicks,
      state.peak,
      state.trough,
      serializeBook(book),
      tapeJson,
      JSON.stringify(live),
      pack.pending,
      pendNotional,
      pendRows,
      pendTicks,
      state.interest,
      state.hype,
      state.ref, // 반올림 전·벽과 무관한 공정가 — 다음 실행이 이어 쓴다(§ toBotState)
      pair,
      guard.lastRun,
      guard.ref,
      guard.version,
      guard.tapeLen,
    ),
  );
  const res = await env.DB.batch(stmts);
  // 커밋이 0행이면 그 사이 다른 요청(폴링·cron)이 같은 상태에서 먼저 커밋한 것 -> 이번 틱은 없던 일이다.
  // 지나온 가격 경로도 빈 배열로 돌려야 한다: 커밋되지 않은 가격으로 트리거를 판정하면(cron 이 이
  // 반환값을 쓴다) 실제로 존재한 적 없는 딥/스파이크로 조건부·SL/TP 가 체결된다.
  if (res[res.length - 1]?.meta.changes !== 1) return { path: [], ctx: { ...unknownCtx(), pendings }, committed: false, tablesFresh: false, touched: false };

  // 방금 깐 유동성에 대기 중 유저 지정가를 walking 매칭(호가 역전/크로스 즉시 체결, 벽 소비 포함).
  // ⚠ 틱마다가 아니라 **커밋 뒤 한 번** — 호가창은 이 커밋으로 한 번 바뀌므로 그 이상은 낭비였다
  // (예전엔 버스트 12틱이면 sweep 도 12번 돌아 쿼리를 그만큼 먹었다).
  // ⚠ 대기 주문이 하나도 없으면 sweep 자체를 건너뛴다 — 위 조회가 이미 "없다"를 알려줬으므로 예전처럼
  // 같은 테이블을 다시 읽어 빈 목록을 확인할 이유가 없다(가장 흔한 경로가 쿼리 0개가 된다).
  // ⚠ cron(wantCtx=false)은 여기서 sweep 하지 않는다 — 같은 실행의 sweepTriggers 가 바로 뒤에 전 유저의 대기 주문을
  // 이 사다리에 대해 평가하므로(§ _trading runTriggers) 두 번 할 이유가 없고, 그 실행의 쿼리 예산(50)을 아낀다.
  const touched = wantCtx && pendings.length > 0 && (await sweepRestingOxPendings(env, pair, pendings, book));
  // sweep 이 실제로 체결을 냈으면 우리가 든 사다리·대기목록은 이미 낡았다 → 호출자가 다시 읽게 한다.
  // ⚠ sweep 이 체결을 냈으면 사다리·대기목록은 이미 낡았고(호출자가 다시 읽는다) 기준가도 그 체결로
  // 옮겨갔다 → 둘 다 버린다. **진행 중 캔들(live)과 대기 묶음(pack)만은 그대로 유효하다** — 체결은 `spot_candles` 에
  // 직접 쓰지 이 칸들을 건드리지 않고, 그 테이블 쪽은 어차피 조회할 때 새로 읽기 때문이다.
  if (!wantCtx) return { path, ctx: unknownCtx(), committed: true, tablesFresh: false, touched }; // cron — 호가창을 그릴 사람이 없다
  return {
    path,
    // ⚠ sweep 이 체결을 냈으면 테이프에도 그 유저 프린트가 붙었다 → 손에 든 테이프 전체(tapeJson)도 낡았다.
    ctx: touched
      ? { book: null, tape: null, pendings: null, live, pack: pack.pending, ref: null, mark: roundOx(px), tapeJson: null }
      : { book, tape: displayTape(tapeJson), pendings, live, pack: pack.pending, ref: roundOx(px), mark: roundOx(px), tapeJson },
    committed: true,
    // 캔들 테이블을 건드린 건 이 커밋의 flush(닫힌 1h·1d 봉, 한 시간치 1분봉 묶음)와 sweep 의 유저 체결뿐이다 — 둘 다 없었으면
    // 커밋 전에 읽은 테이블이 곧 지금 테이블이다(커밋이 이겼다 = 그 사이 이 페어에 다른 쓰기가 없었다, § BotCommitGuard).
    tablesFresh: flushed === 0 && !touched,
    touched,
  };
}

/** runBotTicks 의 결과. `tablesFresh` = 이 실행 뒤에도 **커밋 전에 읽은 캔들 테이블**(spot_candles·spot_candle_packs)이 그대로인가
 * (§ runMarketMakerWith — 호출자가 봇 상태 행과 같은 batch 로 미리 읽어 둔 캔들을 그대로 써도 되나). `touched` = 재호가 sweep 이
 * 대기 지정가를 매칭했다(체결이 났을 수 있다 — 잔고·포지션·주문·테이프·캔들이 바뀌었을 수 있다). */
interface BotTicksOut {
  path: number[];
  ctx: TickCtx;
  /** 커밋이 이겼다(경합에서 졌거나 틱이 없었으면 false — 그 사이 다른 요청이 무엇을 썼는지 모른다). */
  committed: boolean;
  tablesFresh: boolean;
  touched: boolean;
}

/** 통합 폴링 한 번의 봇 몫(§ runMarketMakerWith). */
export interface MarketTick {
  ctx: TickCtx;
  /** 시장이 열려 있는가 — false 면 상장 전·상폐·없는 코인이라 호가도 체결도 캔들도 없다(§ _coins.ts). */
  open: boolean;
  /** 호출자가 같이 읽어 달라고 넘긴 문장들의 결과(넘긴 순서 그대로). null = 못 읽었다(batch 실패) → 호출자가 직접 읽는다. */
  extra: D1Result[] | null;
  /** `extra` 로 미리 읽은 **캔들 테이블**(spot_candles·spot_candle_packs)이 `ctx.live`·`ctx.pack` 과 같은 시점의 것인가 — 틱이 없었으면
   * 같은 batch(한 트랜잭션)라 true, 틱이 있었으면 커밋이 테이블을 건드리지 않았을 때만(§ BotTicksOut.tablesFresh). */
  tablesFresh: boolean;
  /** `extra` 로 미리 읽은 **계정 데이터**를 그대로 써도 되나 — 이 요청의 재호가 sweep 이 대기 지정가를 매칭했거나(누구의 잔고·포지션이든
   * 바뀌었을 수 있다) 커밋이 경합에서 졌으면(이긴 쪽이 sweep 했을 수 있다) false. */
  accountFresh: boolean;
}

/** 폴링(유저 접속) 시 호출 — 재호가 게이트를 통과할 때만 한 틱을 돈다.
 *
 * ⚠ 반환값은 **이 요청이 이미 읽어둔 시장 스냅샷**(§ TickCtx)이다. 통합 폴링(`/api/state?tick=`)이
 * 이걸 `loadSpotMarket` 에 그대로 넘겨 상태 행과 대기 주문을 다시 읽지 않게 한다 — 게이트에 막힌
 * 폴링(가장 흔한 경로)도 여기서 읽은 행 하나로 호가창까지 그려진다. */
export async function runMarketMaker(env: Env, pair: string): Promise<TickCtx> {
  return (await runMarketMakerWith(env, pair)).ctx;
}

/**
 * runMarketMaker 의 본체 — `extra`(호출자의 읽기 문장)를 **봇 상태 행과 같은 batch 로** 읽어 준다(2026-12-09).
 *
 * ⚠⚠ 왜(2026-12-09 "호가·체결이 2~3초 주기로 느리다" 제보): D1 primary 는 서울(ICN)이고 함수는 접속한 엣지에서 돈다. 그날 한국 트래픽이
 * 홍콩(HKG) 대신 싱가포르(SIN) 엣지로 가서 DB 왕복 한 번이 ~200ms 가 됐는데(함수 소요 p50 0.28s → 1.04s, CPU 는 그대로 4~6ms),
 * `?tick=` 하나가 상태 행 → 이 페어 대기 주문 → 커밋 → (캔들 ‖ 계정 읽기 → 응답 읽기) 로 **4~5번 차례로** 오가고 있었다.
 * 지금은 읽기 전부(상태 행 · 이 페어 대기 주문 · 낡았으면 계량기 · 호출자의 캔들·계정 읽기)가 **한 번**이고, 틱이 있으면 커밋 한 번이
 * 더해진다 = **2번**. 미리 읽은 걸 못 믿게 되면(`tablesFresh`/`accountFresh` false) 호출자가 예전처럼 다시 읽는다 — 그 경우만 3~4번.
 * ⚠ batch 는 문장이 몇 개든 D1 호출 1회다(§6 실측) — 읽는 행 수는 예전과 같다(같은 것을 따로 읽던 걸 한 번에 읽을 뿐).
 */
export async function runMarketMakerWith(env: Env, pair: string, extra: D1PreparedStatement[] = []): Promise<MarketTick> {
  // 계량기는 게이트를 통과한 틱만 보지만(§ autoWritesBlocked) 캐시가 낡았을 때(isolate 당 분마다 한 번)는 여기 얹어 왕복을 아낀다.
  // 코인 목록(§ _coins.ts — 응답에 싣는다)도 낡았으면 여기서 같이 읽는다.
  const wantMeter = meterStale();
  const wantCoins = coinsStale();
  const rowStmt = () => env.DB.prepare(`${BOT_ROW_SQL} WHERE id = ?`).bind(pair);
  let row: BotStateRow | null;
  let pendings: PendingLite[] | null = null;
  let extraRes: D1Result[] | null = null;
  try {
    const res = await env.DB.batch([
      rowStmt(),
      // 벽 판정 · 재호가 sweep · 호가창 표시가 이 한 번을 같이 쓴다(§ runBotTicks preloaded, § loadSpotMarket ctx.pendings)
      env.DB.prepare('SELECT id, user_id, side, limit_price AS price, size, reduce_only, last_fill_at FROM pending_orders WHERE symbol=?').bind(pair),
      ...(wantMeter ? [meterReadStmt(env)] : []),
      ...(wantCoins ? [coinsStmt(env)] : []),
      ...extra,
    ]);
    row = (res[0].results[0] as BotStateRow | undefined) ?? null;
    pendings = res[1].results as PendingLite[];
    let at = 2;
    if (wantMeter) primeMeter((res[at++].results[0] as { rows_est?: number } | undefined)?.rows_est);
    if (wantCoins) primeCoins(res[at++].results as CoinRow[]);
    extraRes = res.slice(at);
  } catch (e) {
    // 묶은 읽기가 깨졌다고(옛 DB 의 테이블·컬럼 누락 등) 시장이 서면 안 된다 — 상태 행만 따로 읽고, 나머지는 각자 읽는다(예전 경로).
    console.error(`[ox64] runMarketMaker(${pair}) batch read failed — 따로 읽는다:`, e instanceof Error ? e.message : e);
    row = await rowStmt().first<BotStateRow>();
  }
  // ⚠ 시장이 열려 있는지는 캐시가 아니라 **방금 읽은 행**으로 정한다(§ _coins.ts). 상폐 시각을 처음 본 요청이 정산가를 확정한다 —
  // 그 뒤의 정산은 트리거 평가가 한다(§ _trading settleDelisted, 이 요청이 계정 상태를 실으면 바로 이어서).
  if (row) noteCoin(row);
  if (!row || !isOpenCoin(row)) {
    if (row && needsFreeze(row)) await freezeCoins(env, [pair]);
    return { ctx: unknownCtx(), open: false, extra: extraRes, tablesFresh: false, accountFresh: true };
  }
  const now = Date.now();
  const last = row.last_run;
  const cur = row; // (아래 함수 안에서도 null 이 아님을 타입이 알게)

  // 게이트에 막혔거나 예산이 걸렸으면 틱은 없지만 **방금 읽은 행이 곧 현재 시장**이라 그대로 넘긴다(같은 batch 의 대기 주문까지).
  // 틱을 도는 경우엔 runBotTicks 가 같은 행을 다시 푸므로 여기선 필요할 때만 푼다(CPU — § runBotTicks).
  const asRead = (): MarketTick => ({
    ctx: {
      book: parseBook(cur.book_json),
      tape: displayTape(cur.tape_json), // 체결 목록에 쓰는 만큼만(§ displayTape)
      pendings,
      live: parseLive(cur.live_json),
      pack: cur.pack_json,
      ref: cur.ref_price,
      mark: cur.ref_price,
      tapeJson: cur.tape_json,
    },
    open: true,
    extra: extraRes,
    tablesFresh: true, // 상태 행과 미리 읽은 테이블이 같은 batch(한 트랜잭션)다
    accountFresh: true,
  });
  const gate = BOT_TICK_MIN_MS + Math.random() * (BOT_TICK_MAX_MS - BOT_TICK_MIN_MS);
  if (now - last < gate) return asRead(); // 재호가 주기 전 — 아무것도 안 함(읽기 batch 1회뿐)
  // ⚠ 이번 달 D1 쓰기 예산을 넘겼으면 봇을 돌리지 않는다(§ _budget.ts) — 시장이 멈추는 건 아프지만
  // 예상 못 한 청구서보다는 낫다. 계량값은 위 batch 가 캐시를 채웠으므로(낡았을 때) 여기서 D1 을 다시 읽지 않는다.
  if (await autoWritesBlocked(env, 'bot')) return asRead();

  // ⚠ 선점(claim)용 UPDATE 는 없다 — 커밋 자체가 `last_run` 가드로 선점을 겸한다(§ runBotTicks 커밋).
  // 예전엔 여기서 last_run 만 찍는 조건부 upsert 를 한 번 더 날렸고, 그게 하루 4,688행이었다.
  // 틱 수는 경과 시간으로 정한다 — 평소(1초 폴링)엔 1틱이지만, 한동안 아무도 안 보다가 처음 들어온 폴링은
  // 그 사이를 기준 간격(3초) 틱 여러 개로 나눠 따라잡는다(한 틱에 몇십 초를 몰아 먹으면 봉 안이 직선이 된다).
  // 틱은 메모리에서 돌고 커밋은 한 번이라 **D1 쿼리·쓰기는 틱 수와 무관**하다. CPU 는 틱 수에 비례하지만
  // 따라잡는 중간 틱은 사다리를 건너뛰어 가볍다(§ LadderDebt — 무료 플랜 10ms 는 Pages Functions 에도 걸린다).
  const ticks = last > 0 ? clamp(Math.ceil((now - last) / (TICK_REF_SEC * 1000)), 1, POLL_CATCHUP_MAX_TICKS) : 1;
  const out = await runBotTicks(env, pair, row, ticks, true, pendings ?? undefined);
  return { ctx: out.ctx, open: true, extra: extraRes, tablesFresh: out.tablesFresh, accountFresh: out.committed && !out.touched };
}

/**
 * cron 전용 — 접속자가 없어도 시장이 계속 살아있도록 한 번에 여러 틱을 몰아 돈다(게이트 무시).
 * cron 이 1분마다 부르므로 그 사이의 거래량·가격 움직임을 여기서 만든다(예전엔 5분마다 1틱뿐이라
 * 아무도 안 볼 때 차트가 사실상 멈춰 있었다).
 *
 * 반환값 = 이 버스트가 지나온 **기준가 경로**. cron 이 이걸 트리거 평가에 넘겨 그 1분 안의 딥/스파이크를
 * 조건부가 놓치지 않게 한다(§ cron: 가격 경로 샘플링).
 * `budget` = 이 페어에 쓸 수 있는 틱 수(cron 이 코인 수로 나눈 몫). 유저가 보고 있으면 그보다 적게 돈다(§ burstTicks).
 */
export async function runMarketMakerBurst(env: Env, pair: string, budget: number = BOT_BURST_TICKS): Promise<number[]> {
  // 예산 초과면 이번 버스트는 통째로 건너뛴다(§ _budget.ts) — 버스트당 1회만 판정하면 되므로
  // 틱마다 조회가 붙지 않는다. 트리거 sweep(강제청산·지정가·SL/TP)은 **막지 않는다**: 그건 돈이 걸린
  // 기능이라 멈추면 유저 손실로 이어지고, 애초에 폭주하지도 않는다.
  if (await autoWritesBlocked(env, 'bot')) return [];
  const row = await env.DB.prepare(`${BOT_ROW_SQL} WHERE id = ?`).bind(pair).first<BotStateRow>();
  if (!row || !isOpenCoin(row)) return []; // 상장 전·상폐(§ _coins.ts)
  return (await runBotTicks(env, pair, row, burstTicks(row.last_run, budget), false)).path;
}

/** 한 번의 cron 버스트가 페어마다 남긴 것 — 지나온 기준가 경로(트리거 범위 판정용)와 마지막 기준가(시세 시드). */
export interface BurstResult {
  path: number[];
  ref: number | null; // 커밋에 성공했을 때만(경합에서 졌거나 실패면 null — 호출자가 D1 에서 다시 읽는다)
}

/**
 * cron 전용 — **모든 가상 페어**의 버스트를 돈다. `runMarketMakerBurst` 를 페어마다 부르는 것과 결과가 같지만
 * **읽기를 batch 하나로 묶는다**(2026-10-01, cron CPU 초과 수정).
 *
 * ⚠⚠ 무료 플랜 CPU 10ms 에서 D1 호출은 공짜가 아니다 — 실측 **호출 1회 ≈ isolate CPU 0.45ms**(20회 순차 = 9ms,
 * 같은 20문장 batch 1회 = 0~2ms). 예전엔 페어마다 계량기·상태 행·대기 주문을 따로 읽어 이것만 7회였다. 지금은
 * 계량기 + 전 페어 상태 행 + 전 페어 대기 주문이 **한 번**이고, 페어마다 커밋 batch 1회씩만 남는다.
 * ⚠ batch 가 실패하면(테이블·컬럼 누락 등) 예전 경로(`runMarketMakerBurst`)로 돌아간다 — 한 번에 묶은 읽기가
 * 깨졌다고 시장이 통째로 서면 안 된다. 페어 하나가 터져도 나머지는 계속 돈다.
 */
export async function runMarketMakerBursts(env: Env, budgetPerPair: number): Promise<Record<string, BurstResult>> {
  const out: Record<string, BurstResult> = {};
  let rows: BotStateRow[];
  let pendings: (PendingLite & { symbol: string })[];
  try {
    // 코인 목록도 이 한 번으로 안다 — 전 코인의 행을 읽으므로(상장 전 행은 비어 있고, 상폐된 행은 정산가를 정할 때 비운다).
    const res = await env.DB.batch([
      meterReadStmt(env),
      env.DB.prepare(BOT_ROW_SQL),
      env.DB.prepare(
        'SELECT symbol, id, user_id, side, limit_price AS price, size, reduce_only, last_fill_at FROM pending_orders WHERE symbol IN (SELECT id FROM spot_bot_state)',
      ),
    ]);
    primeMeter((res[0].results[0] as { rows_est?: number } | undefined)?.rows_est);
    rows = res[1].results as BotStateRow[];
    pendings = res[2].results as (PendingLite & { symbol: string })[];
    primeCoins(rows);
  } catch (e) {
    console.error('[ox64] runMarketMakerBursts batch read failed — 페어별 경로로:', e instanceof Error ? e.message : e);
    await ensureCoins(env);
    for (const { id: p } of coinRows().filter((c) => isOpenCoin(c))) {
      try {
        const path = await runMarketMakerBurst(env, p, budgetPerPair);
        out[p] = { path, ref: null }; // 이 경로는 대기 주문 유무를 모른다 — 시세는 호출자가 다시 읽는다
      } catch (err) {
        console.error(`[ox64] marketMaker(${p}) failed:`, err instanceof Error ? err.message : err);
      }
    }
    return out;
  }
  // 상폐 시각이 지난 코인의 정산가를 정한다 — 아무도 안 보고 있으면 여기가 처음이다(정산은 바로 뒤의 /sweep 이 한다). 예산과 무관하다.
  const due = rows.filter((r) => needsFreeze(r)).map((r) => r.id);
  if (due.length) await freezeCoins(env, due);
  // 예산 초과면 버스트를 통째로 건너뛴다(§ runMarketMakerBurst) — 계량값은 위 batch 가 이미 캐시에 넣었다.
  if (await autoWritesBlocked(env, 'bot')) return out;
  for (const row of rows) {
    // 상장 전 코인은 돌리지 않는다 — 상장 시각이 지난 첫 실행이 상장가 행에서 시장을 연다. 상폐된 코인도(§ _coins.ts).
    if (!isOpenCoin(row)) continue;
    const pair = row.id;
    try {
      const ticks = burstTicks(row.last_run, budgetPerPair);
      const mine = pendings.filter((p) => p.symbol === pair);
      const { path } = await runBotTicks(env, pair, row, ticks, false, mine);
      // 커밋된 마지막 기준가를 시드로 넘긴다 — cron 경로는 커밋 뒤 sweep 을 하지 않으므로(§ runBotTicks wantCtx) 대기 주문이
      // 있어도 기준가가 그 사이 바뀌지 않는다. 커밋이 경합에서 졌으면 path 가 비어 null(호출자가 다시 읽는다).
      out[pair] = { path, ref: path.length ? path[path.length - 1] : null };
    } catch (e) {
      console.error(`[ox64] marketMaker(${pair}) failed:`, e instanceof Error ? e.message : e);
    }
  }
  return out;
}

/** mark 에 정산한 체결(강제청산)을 합성 시장에도 반영한다 — 호가 소비·체결 테이프·캔들·봇 재고. 가격은 안 옮긴다(§ 유저 체결이
 * 가격을 옮기는 폭): 이미 그 가격(mark)에 정산된 것이라 옮길 거리가 없고, 평가 때 읽은 mark 로 되쓰면 그 사이의 봇 틱을 되돌린다. */
export async function recordVirtualFill(
  env: Env,
  pair: string,
  uid: string,
  price: number,
  takerSide: 'buy' | 'sell',
  size: number,
): Promise<void> {
  price = roundOx(price); // 체결내역도 4자리 틱 유지
  const now = Date.now();

  // ⚠ 체결 테이프에만 기록하고 호가창은 그대로 두면 "체결은 찍히는데 호가는 그대로"인 이상한 상태가
  // 됨 — 실제 매칭처럼 반대편 최우선호가부터 이 체결수량만큼 소비(줄이거나 다 채움)한다.
  // ⚠ 예전엔 이걸 "최우선호가 SELECT → UPDATE" 를 최대 50번 **왕복**하며 했다(체결 1건에 D1 쿼리 100개).
  // 지금은 사다리가 JSON 한 칸이라 한 번 읽어 메모리에서 깎고 아래 batch 에 되쓰기 1문장만 얹는다.
  const oppositeSide: 'buy' | 'sell' = takerSide === 'buy' ? 'sell' : 'buy';
  const bookRow = await env.DB.prepare(`SELECT ${BOOK_COLS} FROM spot_bot_state WHERE id=?`).bind(pair).first<BookRow>();
  if (!bookRow || !isOpenCoin(bookRow)) return; // 상폐된 코인엔 반영할 시장이 없다(§ _coins.ts)
  const book = parseBook(bookRow.book_json);
  const fills = new Map<string, BotFill>(); // 상대편이 된 봇들(재고/현금/수수료 정산용)
  let remaining = size;
  for (const level of makerLevels(book, oppositeSide, null)) {
    if (remaining <= EPS) break;
    const consumed = Math.min(level.size, remaining);
    level.size -= consumed;
    // 재고 정산은 유저가 실제로 정산받은 가격(price)으로 — 호가창 소비는 "그만큼 물량이 나갔다"는 표시일 뿐,
    // 유저의 손익은 이미 이 price 로 확정돼 있어서 레벨 가격으로 부기하면 양쪽 장부가 어긋난다.
    addBotFill(fills, book.owner, price * consumed, consumed);
    remaining -= consumed;
  }
  // 호가창이 얇아 다 못 채운 잔량도 체결 자체는 성립한 물량이다(봇이 무한 풀로 받아준 셈) — 한 봇 앞으로 단다.
  if (remaining > EPS) {
    addBotFill(fills, BOT_USER_IDS[Math.floor(Math.random() * BOT_USER_IDS.length)], price * remaining, remaining);
  }

  await env.DB.batch([
    bookWriteStmt(env, pair, book, bookRow.book_version),
    userTapeStmt(env, pair, [{ price, size }], takerSide, now),
    userImpactStmt(env, pair, null, size),
    ...candleUpsertOne(env, pair, price, size, takerSide, now), // 영속 캔들 갱신
    // 이 경로(호가창 walking 을 안 타는 SL/TP 정산 등)의 상대편도 봇이다 — 재고/현금/수수료를 똑같이 정산한다.
    ...(await botFillStmts(env, pair, fills, oppositeSide, now)),
  ]);
}

// ── OX/USDT 실제 호가창 매칭 엔진 ───────────────────────────────────────────
// ⚠ 근본 재설계: 예전엔 유저 주문을 호가창과 무관하게 스칼라 ref 한 값에 "전량" 체결해서
// (1) 있지도 않은 물량이 즉시 체결되고 (2) 최우선 호가보다 유리한 유령가격에 체결되는 심각한
// 버그가 있었다. 이제 유저 주문은 봇이 실제로 깐 호가(spot_orders)를 가격-시간 우선순위로
// walking 하며 체결한다 — 있는 물량만, 실제 호가 가격에, 최우선호가보다 유리하게는 절대 안 체결.
// 못 채운 잔량은 지정가면 호가창에 남아 대기(다음 유동성에 매칭), 시장가면 버린다.
// 체결된 물량만큼 상대(봇)의 재고/현금도 정산한다(botFillStmts) — 잔고 가드는 없다(무한 유동성 풀).

// ⚠⚠ 체결 쓰기는 전부 **한 batch** 다(2026-10-01). 잔고 차감·주문/포지션 선점은 batch 안의 조건부 문장 + 가드(§ _shared
// guardStmt)라, 그 사이 다른 요청이 무엇을 바꿨든·쿼리 한도에 걸렸든 "전부 아니면 전무"다. 예전엔 차감·선점을 단독으로 먼저
// 하고 나머지를 batch 로 보내서, 두 번째가 실패하면 증거금만 빠지거나(진입) 환급이 두 번 되거나(동시 청산) 했다(감사).
// 포지션 합치기는 읽어 둔 값이 아니라 SQL 상대값으로(§ _shared positionAddStmts) — 동시 물타기가 서로를 덮어쓰지 않는다.
//
// ⚠⚠ **유저 체결 뒤 기준가는 그 체결의 가중평균가를 넘지 않는다**(2026-10-01, 예전엔 마지막 체결가). 큰 주문은 사다리를 먹어 올라가며
// 가격을 밀어 올리는데, 기준가를 그 꼭대기에 두면 다음 봇 호가가 꼭대기 근처에 깔려 **자기가 밀어 올린 가격에 바로
// 되파는** 순환이 이익이 됐다(지정가 청산·SL/TP 로 꼭대기 근처 매수호가를 반복해서 먹는다). 꼭대기까지의 나머지는 꼬리(wick)로만
// 남는다 — 실제 시장의 "일시 충격은 빠지고 영구 충격만 남는다"와 같은 모양. 체결 테이프·캔들 종가는 그대로 마지막 체결가다(실제로 찍힌
// 가격). 평균가 안에서 얼마나 가는지는 수량과 그 계정의 보유량이 정한다(2027-01-01, § 유저 체결이 가격을 옮기는 폭).

// ── 시장가 = 스냅샷 매칭, **호가에 있는 물량만**(2026-10-02) ─────────────────────────────
// matchMarketOxOrder·closePositionAgainstBook 은 봇 호가를 **스냅샷 1회**로 읽어 **메모리에서 walking** 하고 결과를 **단일
// batch** 로 적용한다(왕복이 주문 크기와 무관하게 상수 — 예전엔 청크마다 D1 을 왕복해 대량 주문이 느리고·조금씩·멈췄다).
// ⚠⚠ 사다리를 다 먹으면 **거기서 멈춘다** — 진입은 남은 수량을 버리고(IOC), 청산은 남은 수량을 포지션에 그대로 둔다.
// 예전엔 사다리 소진 뒤 봇이 "무한 유동성"으로 잔량을 24스텝·최대 3% 충격에 전부 받아 줘서(`synthMaker`), 호가창에 십수만 개뿐인데
// 1e20 개 시장가가 3% 안에 즉시 전량 체결됐다(제보 "호가 물량 상관없이 아무리 큰 값도 바로 체결된다"). 실제 거래소에 없는 유동성이다.
// 다음 틱(≈1초)에 봇이 사다리를 다시 깔면 이어서 주문하면 된다. ⚠ 합성 흡수를 되살리지 말 것.
// 지정가(limitPrice != null) 청산도 같다 — 크로스되는 호가가 없으면 잔량은 대기한다.
const MAKER_SNAPSHOT_LIMIT = 60; // 스냅샷으로 읽어오는 봇 호가 레벨 수(실제 사다리는 ~22 + 벽)
// 유저 체결이 옮긴 폭 중 적정가(anchor)도 따라가는 몫. 2026-10-28 부터 가격엔 되돌림이 없어(§ 마팅게일 문단) anchor 는 군중 심리(과열
// 판정)에만 쓰인다 — 이 값은 "큰 체결 뒤 군중이 새 가격을 얼마나 빨리 받아들이나"만 정하고, 시장충격은 기준가·공정가에 그대로 남는다.
const ANCHOR_TRADE_PULL = 0.5;

// ── 시작 손실(2027-01-01) ─────────────────────────────────────────────────
// 평균 체결가와 체결 뒤 기준가가 벌어지면 포지션은 그만큼 손실로 시작한다(실제 거래소의 open loss). 250배의 증거금은 0.4% 뿐이라 얇은
// 호가를 쓸면 들어가자마자 강제청산될 수 있다 → 시장가 진입은 시작 손실이 (증거금의 절반 + 남는 돈) 을 넘지 않는 수량까지만 연다
// (§ matchMarketOxOrder). 걸어 둔 지정가는 제 가격에 체결되고 가격도 안 옮기므로 해당 없다.

/** 이 체결을 **덮친 쪽**(taker). 유저가 시장가/marketable 지정가로 들어가면 'user', 이미 걸려 있던
 * 유저 지정가를 봇 호가가 덮치면 'bot' — **체결내역 라벨(매수/매도 색)만** 이걸로 뒤집힌다(포지션·잔고·
 * 상대방 기록은 유저가 실제로 사고판 방향 그대로다). 실제 거래소와 같은 규칙: 내 매수 지정가가 상대의
 * 시장가 매도에 채워지면 그 체결은 테이프에 '매도'로 뜬다. */
export type Aggressor = 'user' | 'bot';
/** taker 방향 = 유저가 사고파는 방향(유저가 덮쳤을 때) 또는 그 반대(봇이 덮쳤을 때). */
const takerSideOf = (userSide: 'buy' | 'sell', aggressor: Aggressor): 'buy' | 'sell' =>
  aggressor === 'user' ? userSide : userSide === 'buy' ? 'sell' : 'buy';

/** 대기 지정가가 지금 사다리에서 **한 레벨이라도** 체결될 수 있나(메모리 판정, D1 없음). 진입·청산 공통 —
 * 롱(매수) 주문은 매도호가 ≤ 지정가, 숏(매도) 주문은 매수호가 ≥ 지정가를 먹는다(청산 주문의 side 도 같은 규칙). */
function crossesBook(book: BotBook, side: string, limitPrice: number): boolean {
  return makerLevels(book, side === 'long' ? 'sell' : 'buy', limitPrice).some((l) => l.size > EPS);
}

/** 이 대기 주문들 중 **지금 호가창과 크로스하는 것**의 id(2026-10-01). 사다리는 페어마다 한 번에 읽는다(문장 1개).
 * 트리거 평가(§ _trading runTriggers)가 안 걸릴 주문까지 매칭 함수(주문·포지션·요율·사다리를 각자 다시 읽는다)를
 * 부르지 않게 거르는 용도다 — 대기 주문 몇 개로 요청당 쿼리 50 을 넘기던 경로. */
export async function crossingOxPendings(env: Env, pendings: PendingRow[], known?: Record<string, BotBook>): Promise<Set<string>> {
  const out = new Set<string>();
  const pairs = [...new Set(pendings.map((p) => p.symbol).filter((s) => isVirtualSymbol(s)))];
  if (pairs.length === 0) return out;
  // 호출자가 이미 쥔 사다리(통합 폴링이 방금 커밋한 것 — § _trading scanTriggers opts.books)는 다시 읽지 않는다. 미리 거르는 용도라
  // 조금 낡아도 안전하다(실제 매칭은 사다리를 새로 읽는다).
  const books = new Map<string, BotBook>(Object.entries(known ?? {}).filter(([id]) => pairs.includes(id)));
  const unread = pairs.filter((id) => !books.has(id));
  if (unread.length) {
    const rows = (
      await env.DB.prepare(`SELECT id, book_json FROM spot_bot_state WHERE id IN (${unread.map(() => '?').join(',')})`)
        .bind(...unread)
        .all<{ id: string; book_json: string | null }>()
    ).results;
    for (const r of rows) books.set(r.id, parseBook(r.book_json));
  }
  for (const p of pendings) {
    const book = books.get(p.symbol);
    if (book && crossesBook(book, p.side, p.limit_price)) out.add(p.id);
  }
  return out;
}

/**
 * 유저 지정가(pending_orders) 하나를 봇 호가창에 walking 매칭한다(신규 제출·대기 중 공용).
 * 증거금은 생성 시 limit_price 로 잠갔으므로 실제 체결가(더 유리)와의 차액을 환불한다. 못 채운 잔량은
 * pending 에 그대로 남아 대기 → 다음 유동성/틱에서 이어서 체결(runMarketMaker·checkTriggers 가 호출).
 * 반환 = 이번에 체결된 수량(0 = 크로스되는 호가가 없거나, 그 사이 다른 경로가 먼저 처리했다).
 */
export async function matchLimitPendingAgainstBook(env: Env, pendingId: string, aggressor: Aggressor = 'user'): Promise<number> {
  const p = await env.DB.prepare('SELECT * FROM pending_orders WHERE id=?').bind(pendingId).first<PendingRow>();
  // 페어는 주문 행에서 온다 — 호출부가 심볼을 따로 넘길 필요가 없고, 잘못된 페어로 매칭될 수도 없다.
  if (!p || !isVirtualSymbol(p.symbol) || p.reduce_only) return 0;
  const pair = p.symbol;
  if (p.size <= EPS) {
    await pendingClaimStmt(env, p).run();
    return 0;
  }
  const isLong = p.side === 'long';
  const makerSide: 'buy' | 'sell' = isLong ? 'sell' : 'buy'; // 봇이 잡는 쪽(롱이면 봇이 매도)
  const userSide: 'buy' | 'sell' = isLong ? 'buy' : 'sell'; // 유저가 실제로 사고파는 방향(장부·상대방 기록용)
  const tapeSide = takerSideOf(userSide, aggressor); // 체결내역에 찍히는 taker 방향

  // ── 1) 필요한 값을 한 번에 확보. ⚠ 예전엔 **청크마다** pending 재조회 + 최우선호가 SELECT + 봇호가
  //        claim + 포지션 SELECT + batch 를 최대 500회 왕복해서, 체결 하나가 D1 쿼리 수백 개를 먹었다
  //        (invocation당 1,000 한도를 혼자 태울 수 있었다). 지금은 시장가 경로와 같은 "스냅샷 → 메모리
  //        walking → 단일 batch" 패턴이다. 포지션은 레버리지만 본다(합치기는 SQL 이 한다). ──
  // ⚠⚠ 원웨이(§ _shared 원웨이 모드): 이 심볼의 포지션을 양방향으로 한 번에 읽는다 — 반대 포지션(opp)이 있으면 walking 의 앞
  // 부분이 그걸 먼저 줄이고(그 몫에 잠가 둔 증거금은 전부 돌려준다), 다 닫은 뒤 남는 수량만 연다. 같은 방향은 레버리지만 본다.
  const [held, me, bookRow] = await Promise.all([
    heldPositions(env, p.user_id, pair),
    // 잔고(추가 증거금 한도)와 요율은 같은 users 행 — 한 번에(요율은 이 주문 전체에 한 번만 확정, 청크마다 읽으면 도중에 등급이 바뀐다)
    env.DB.prepare('SELECT balance, total_volume FROM users WHERE id=?').bind(p.user_id).first<{ balance: number; total_volume: number }>(),
    env.DB.prepare(`SELECT ${PRICE_COLS}, ${BOOK_COLS} FROM spot_bot_state WHERE id=?`).bind(pair).first<PriceRow & BookRow>(),
  ]);
  if (!bookRow || !isOpenCoin(bookRow)) return 0; // 상폐된 코인 — 정산이 이 주문을 지우고 증거금을 돌려준다(§ _trading settleDelisted)
  const limitFeeRate = vipOf(me?.total_volume ?? 0).rate;
  const { opp, same } = splitHeld(held, p.side);
  const effLev = same ? same.leverage : p.leverage; // 물타기 시 기존 레버리지 고정
  const dirOpp = opp?.side === 'long' ? 1 : -1;
  const book = parseBook(bookRow.book_json);
  // ⚠⚠ 증거금은 **실제 체결가 기준**이어야 한다(2026-10-01). 주문 때는 지정가 기준으로 잠갔으므로, 지정가보다 유리하게 체결되면
  // (숏을 더 비싸게 · 레버리지가 더 낮은 기존 포지션에 합침) 잠근 것보다 더 든다. 그 차이를 안 걷으면 **레버리지 상한이 뚫린다** —
  // 1e-12 에 숏 지정가를 걸면 잠그는 돈이 ≈0 인데 매수호가 전부(~1.0)에 체결돼 증거금 없는 포지션이 생겼다(감사). 그래서 추가분은
  // 지금 잔고(현금, 보수적으로 미실현이익 제외) 안에서만 걷고, 모자라면 **감당되는 만큼만** 체결한다(나머지는 대기).
  const lockedPerUnit = p.limit_price / p.leverage;
  let extraBudget = opp ? 0 : Math.max(0, me?.balance ?? 0) * (1 - 1e-9); // 반대 포지션이 있으면 그걸 다 닫은 순간 다시 잰다
  let budgetReady = !opp;
  let marginDelta = 0; // 잠근 증거금 − 실제 증거금(+ 환불 / − 추가로 걷을 돈). 줄이는 몫은 잠근 것 전부가 환불이다.
  let openDelta = 0; // 그중 여는 몫의 것(추가로 걷을 돈이 있었나 — 가드 여부)

  // ── 2) 지정가를 크로스하는 레벨만, 있는 물량만 메모리에서 walking(최우선호가보다 유리하게는 안 삼). ──
  let reduceLeft = opp ? opp.size : 0;
  let rFilled = 0;
  let rCost = 0;
  let rPnl = 0;
  let oFilled = 0;
  let oCost = 0;
  let openPx = 0;
  let high = 0;
  let low = Infinity;
  let lastPx = 0;
  let remaining = p.size;
  const walked: { price: number; size: number }[] = []; // 체결 테이프에 찍을 실제 체결들(가격대별)
  const record = (level: BookLevel, take: number) => {
    level.size -= take;
    remaining -= take;
    walked.push({ price: level.price, size: take });
    if (openPx === 0) openPx = level.price;
    high = Math.max(high, level.price);
    low = Math.min(low, level.price);
    lastPx = level.price;
  };
  for (const level of makerLevels(book, makerSide, p.limit_price)) {
    if (remaining <= EPS) break;
    if (level.size <= EPS) continue;
    if (reduceLeft > EPS) {
      const t = Math.min(remaining, level.size, reduceLeft);
      marginDelta += t * lockedPerUnit; // 줄이는 몫엔 증거금이 안 든다 — 잠가 둔 것 전부 환불
      rFilled += t;
      rCost += level.price * t;
      rPnl += (level.price - opp!.entry_price) * t * dirOpp;
      reduceLeft -= t;
      record(level, t);
      if (remaining <= EPS || level.size <= EPS || reduceLeft > EPS) continue;
    }
    if (opp && !budgetReady) {
      // 반대 포지션을 다 닫았다(reduceLeft 소진 + 이 단계에 물량·주문이 남음) — 추가 증거금 한도에 돌려받는 현금(증거금 + 실현손익 −
      // 청산 수수료)을 더한다. ⚠ 0 으로 자르지 않는다 — 큰 손실을 실현해 현금이 음수가 되면 여는 몫은 추가 증거금을 한 푼도 못 쓰고
      // (아래 가드와 같은 식), 그래야 가드가 줄이는 몫까지 통째로 되돌려 청산이 영영 막히는 일이 없다.
      const terms = [me?.balance ?? 0, opp.margin, rPnl, rCost * limitFeeRate];
      extraBudget = terms[0] + terms[1] + terms[2] - terms[3] - 1e-9 * terms.reduce((a, v) => a + Math.abs(v), 0);
      budgetReady = true;
    }
    let take = Math.min(remaining, level.size);
    if (take <= EPS) continue;
    const dPerUnit = lockedPerUnit - level.price / effLev; // 이 레벨 1개당 증거금 차이(+ 환불 / − 추가)
    let capped = false;
    if (dPerUnit < 0 && marginDelta + take * dPerUnit < -extraBudget) {
      take = (marginDelta + extraBudget) / -dPerUnit; // 추가 증거금이 감당되는 만큼만
      capped = true;
      if (!(take > EPS)) break;
    }
    marginDelta += take * dPerUnit;
    openDelta += take * dPerUnit;
    oFilled += take;
    oCost += level.price * take;
    record(level, take);
    if (capped) break;
  }
  const filled = rFilled + oFilled;
  if (filled <= EPS) return 0; // 크로스되는 봇 호가 없음(또는 추가 증거금을 하나도 감당 못 함) → 잔량은 그대로 대기

  // ── 3) 증거금 정산 — 포지션 증거금 = 실제 체결가 기준(oCost/effLev). 잠근 금액과의 차액(marginDelta)은 환불하거나(+) 추가로
  //        걷는다(−, 아래 가드). 예전엔 추가분을 못 걷으면 전량을 지정가로 바꿔 정산했다(실제로 먹은 호가와 장부 가격이 달랐다). ──
  const locked = lockedPerUnit * filled; // 이 체결분에 대해 주문 시점에 잠가둔 증거금(줄인 몫 포함)
  const cost = rCost + oCost;
  const fillAvg = cost / filled;
  const opens = oFilled > EPS;
  const posMargin = oCost / effLev;
  const rFee = rCost * limitFeeRate;
  const oFee = oCost * limitFeeRate;
  const net = opp && rFilled > EPS ? netCutOf(opp, rFilled, rCost) : null;

  // ── 4) 선점 + 나머지를 **한 batch** 로. 주문을 읽은 그대로일 때만(수량·증거금·지정가 CAS) 줄이거나 지우고, 가드가 그걸
  //        확인한다 — 유저 폴링과 cron sweep 이 같은 주문을 동시에 집었거나 그 사이 수정·취소됐으면 batch 전체가 되돌려진다. ──
  const now = Date.now();
  const newPendingSize = p.size - filled;
  const claim =
    newPendingSize <= sizeEps(p.size) // 잔량 판정도 수량 비례(대량 주문의 먼지 잔량이 영원히 남지 않게)
      ? pendingClaimStmt(env, p)
      : // ⚠ 부분 체결이면 시각도 같이 찍는다 — 재체결 간격 하한 판정용(§ PARTIAL_FILL_COOLDOWN_MS).
        // 어차피 쓰는 UPDATE 에 컬럼 하나가 붙을 뿐이라 쓰기 비용은 그대로 1행이다.
        env.DB.prepare(
          'UPDATE pending_orders SET size=?, margin=?, last_fill_at=? WHERE id=? AND user_id=? AND size=? AND margin=? AND limit_price=?',
        ).bind(newPendingSize, Math.max(0, p.margin - locked), now, p.id, p.user_id, p.size, p.margin, p.limit_price);
  const prints = splitPrints(walked);
  const stmts: D1PreparedStatement[] = [claim, guardStmt(env)];
  // 반대 포지션 선점(읽은 수량·증거금 그대로일 때만 줄인다) — 그 사이 다른 청산·체결이 바꿨으면 batch 전체가 되돌려지고 주문은 대기.
  if (net) stmts.push(positionClaimStmt(env, p.user_id, net.pos, net.cut), guardStmt(env));
  stmts.push(bookWriteStmt(env, pair, book, bookRow.book_version));
  if (opens) {
    stmts.push(
      ...positionAddStmts(env, {
        uid: p.user_id,
        symbol: pair,
        side: p.side,
        price: oCost / oFilled,
        size: oFilled,
        leverage: effLev,
        margin: posMargin,
        stopLoss: p.stop_loss,
        takeProfit: p.take_profit,
        now,
      }),
    );
  }
  stmts.push(
    // 체결 테이프는 walking 한 가격대별로 여러 줄(상한 USER_PRINT_MAX), 캔들은 walking 구간의 OHLC.
    userTapeStmt(env, pair, prints, tapeSide, now),
    userImpactStmt(env, pair, moveBy(bookRow, userImpact(bookRow.ref_price, fillAvg, isLong ? 1 : -1, filled, netOf(held), aggressor)), filled),
    ...candleUpsertStmts(env, pair, { open: openPx, high, low, close: roundOx(lastPx), volume: filled, ...sideVol(tapeSide, filled) }, now),
  );
  // 체결 이력(주문내역)엔 이번 호출의 체결을 가중평균가로 — 줄인 몫(close, 실현손익)과 연 몫(open)을 따로 1건씩.
  if (net) {
    stmts.push(
      orderRowStmt(env, p.user_id, pair, net.pos.side, net.price, net.cut.size, net.pos.leverage, 'close', net.pnl, now),
      ...feeAccrualStmts(env, p.user_id, pair, 'close', rCost, limitFeeRate, rFee, now, prints.length),
    );
  }
  if (opens) {
    stmts.push(
      orderRowStmt(env, p.user_id, pair, p.side, oCost / oFilled, oFilled, effLev, 'open', null, now),
      ...feeAccrualStmts(env, p.user_id, pair, 'open', oCost, limitFeeRate, oFee, now, prints.length),
    );
  }
  // 지정가도 체결 시점에 수수료를 뗀다. 증거금 차액(+ 줄인 몫의 환급)과 상계해 한 번의 잔고 조정으로 처리한다.
  // ⚠ 여는 몫에 추가 증거금이 필요하면(openDelta < 0) 그걸 가드한다 — 지금 잔고(+ 줄인 몫이 돌려주는 현금)가 그만큼 있어야 하고(읽은 뒤
  // 바뀌었으면 batch 전체가 되돌려진다), 수수료는 가드하지 않는다(실제 코인 지정가와 같다 — 잔고를 다 잠근 주문도 체결은 돼야 한다,
  // 모자라면 강제청산이 처리).
  const reduceCash = net ? net.cut.margin + net.pnl - rFee : 0;
  const guardAmt = marginDelta + reduceCash;
  const delta = guardAmt - oFee;
  if (openDelta < -EPS) {
    stmts.push(
      env.DB.prepare('UPDATE users SET balance=balance+? WHERE id=? AND balance+? >= 0').bind(delta, p.user_id, guardAmt),
      guardStmt(env),
    );
  } else if (Math.abs(delta) > EPS) {
    stmts.push(env.DB.prepare('UPDATE users SET balance=balance+? WHERE id=?').bind(delta, p.user_id));
  }
  // 유저가 롱(매수)이면 봇이 판 쪽(sell) — 봇 현금 +, 재고 −.
  const limitMakerFills = new Map<string, BotFill>();
  addBotFill(limitMakerFills, book.owner, cost, filled);
  stmts.push(...(await botFillStmts(env, pair, limitMakerFills, makerSide, now)));
  return (await guardedBatch(env, stmts)) ? filled : 0;
}

/** 시장가 체결 준비의 읽기 넷(순서 = matchMarketOxOrder) — 이 심볼 포지션 · 내 잔고·요율 · 봇 사다리(기준가·적정가와 같은 행) · 봇 거래대금.
 * 주문 경로는 이걸 트리거 점검의 읽기 batch 에 같이 실어 미리 읽는다(§ _trading TriggerScan.extra, 2026-12-09 — DB 왕복 하나가 준다). */
export function marketOrderReadStmts(env: Env, uid: string, pair: string): D1PreparedStatement[] {
  return [
    env.DB.prepare('SELECT * FROM positions WHERE user_id = ? AND symbol = ? ORDER BY opened_at').bind(uid, pair),
    env.DB.prepare('SELECT balance, total_volume FROM users WHERE id=?').bind(uid),
    // 기준가·적정가와 **봇 사다리를 같은 한 행에서** 함께 읽는다(예전엔 호가창을 따로 SELECT 했다).
    env.DB.prepare(`SELECT ${PRICE_COLS}, ${BOOK_COLS} FROM spot_bot_state WHERE id=?`).bind(pair),
    env.DB.prepare(BOT_VOL_SQL).bind(...BOT_USER_IDS),
  ];
}

/** 청산 준비의 읽기 셋(순서 = closePositionAgainstBook) — 내 요율 · 봇 사다리(기준가·적정가와 같은 행) · 봇 거래대금.
 * 페어 대신 포지션 id 로 주면 그 포지션의 페어를 서브쿼리로 고른다 — 주문 경로가 포지션을 읽기도 전에 같은 batch 로 미리 읽을 때(§ order.ts close). */
export function closeReadStmts(env: Env, uid: string, by: { pair: string } | { positionId: string }): D1PreparedStatement[] {
  return [
    env.DB.prepare('SELECT total_volume FROM users WHERE id = ?').bind(uid),
    'pair' in by
      ? env.DB.prepare(`SELECT ${PRICE_COLS}, ${BOOK_COLS} FROM spot_bot_state WHERE id=?`).bind(by.pair)
      : env.DB.prepare(
          `SELECT ${PRICE_COLS}, ${BOOK_COLS} FROM spot_bot_state WHERE id = (SELECT symbol FROM positions WHERE id = ? AND user_id = ?)`,
        ).bind(by.positionId, uid),
    env.DB.prepare(BOT_VOL_SQL).bind(...BOT_USER_IDS),
  ];
}

/** 체결 함수(matchMarketOxOrder · closePositionAgainstBook)의 왕복 줄이기 입출력(2026-12-09 — DB 는 서울, 함수는 접속한 엣지라 왕복 한 번이
 * 50~200ms 고 주문의 지연은 곧 왕복 수다, §6).
 * - pre  = 위 읽기(marketOrderReadStmts / closeReadStmts)를 호출자가 **미리** 읽은 결과 — 있으면 다시 안 읽는다.
 *          ⚠ 읽은 뒤 이 요청이 아무것도 쓰지 않았을 때만 넘길 것(§ _trading TriggerScan.extra 가 그 판정을 한다). 다른 요청이 그 사이
 *          바꾼 것은 체결 batch 의 가드(선점·잔고)가 예전과 똑같이 막는다 — 사다리는 원래 best-effort 다.
 * - tail = 체결 batch **맨 끝**에 붙일 읽기(§ _shared stateReadStmts) — 쓰기 직후의 계정 상태를 같은 왕복에 받는다(결과 = 반환의 `tail`).
 *          가드에 걸려 되돌려지면 null. */
export interface FillIO {
  pre?: D1Result[] | null;
  tail?: D1PreparedStatement[];
}

/**
 * OX 시장가 주문 — 봇 호가창을 가격 제한 없이 walking 하며 **호가에 있는 만큼만** 체결(잔량은 버림 = IOC).
 * 증거금은 실제 체결가 기준으로 차감(잔고가 부족하거나 시작 손실이 크면 감당 가능한 만큼만). 체결 총량 반환.
 * `short` = 요청 수량을 다 못 채운 이유('liquidity' 호가 물량 부족 / 'margin' 증거금 한도) — 호출부가 유저에게 알린다.
 * `extra(filled)` = 같은 batch 에 함께 실을 문장(조건부 주문의 체결 기록·선점 — § _trading conditionalFillStmts).
 * 그 안의 가드가 걸리면 체결까지 통째로 되돌려진다.
 */
export async function matchMarketOxOrder(
  env: Env,
  pair: string,
  uid: string,
  side: string,
  size: number,
  leverage: number,
  sl: number | null,
  tp: number | null,
  floorPnL = 0, // 크로스 가용 = 여유잔고 + floorPnL(전 포지션 미실현손익). balance 는 -floorPnL 까지 허용.
  extra?: (filled: number) => D1PreparedStatement[],
  /** 가격 상한(매수)·하한(매도) — 주면 그보다 불리한 호가는 안 먹는다. marketable 지정가의 "즉시 체결 몫"(§ order.ts placeLimitLegs)용. */
  limitPrice: number | null = null,
  io: FillIO = {},
): Promise<{
  filled: number;
  avgPrice: number;
  mark?: number; // 체결 뒤의 기준가(§ userImpact) — 화면 시세는 이걸 쓴다(평균 체결가가 아니다)
  reason?: 'liquidity' | 'margin' | 'changed' | 'closed'; // closed = 상장 전·상폐된 코인
  short?: 'liquidity' | 'margin';
  reduced: number; // 반대 포지션에서 줄인 수량(원웨이)
  opened: number; // 새로 열거나 같은 방향에 합친 수량
  closedSide: string | null;
  /** io.tail 의 결과(체결이 커밋됐을 때만) */
  tail?: D1Result[] | null;
}> {
  const isLong = side === 'long';
  const openMakerSide: 'buy' | 'sell' = isLong ? 'sell' : 'buy'; // 봇이 잡는 쪽(롱 진입이면 봇이 매도)
  const none = (reason: 'liquidity' | 'margin' | 'changed' | 'closed') => ({ filled: 0, avgPrice: 0, reason, reduced: 0, opened: 0, closedSide: null });

  // ── 1) 필요한 값을 몇 번의 read 로 한 번에 확보(예전엔 청크마다 read/batch 왕복이라 대량이 느리고
  //        리쿼트와 경합해 정체됐다). 수수료율은 주문 전체에 한 번만 확정(청크마다 등급이 바뀌지 않게). ──
  // ⚠⚠ 원웨이(§ _shared 원웨이 모드): 이 심볼의 포지션을 양방향으로 한 번에 읽는다 — 반대 포지션(opp)이 있으면 walking 의 앞
  // 부분이 그걸 먼저 줄이고(증거금 불필요), 다 닫은 뒤 남는 수량만 연다. 같은 방향(same)은 레버리지만 본다(합치기는 SQL 상대값).
  // ⚠⚠ 체결 준비에 필요한 읽기 넷(이 심볼 포지션 · 내 잔고·요율 · 봇 사다리 · 봇 거래대금)을 **batch 한 번**에(2026-11-20).
  // 예전엔 하나씩 차례로 읽어 DB 를 네 번 오갔다 — DB 는 서울(ICN)에 있고 함수는 접속한 엣지(홍콩·도쿄·미국 서부…)에서 돌아서,
  // 왕복 한 번이 50~150ms 다. 주문 한 건이 15~16번 오가 운영에서 ~2.7초였다("전부 청산이 안 먹힌다" 조사). 읽기끼리는 서로의
  // 결과가 필요 없으므로 한 번에 보내도 값은 같다. 잔고와 요율은 같은 users 행이라 한 문장이다. 호출자가 트리거 점검과 같은 batch 로
  // 미리 읽었으면 그걸 쓴다(§ FillIO.pre — 왕복이 하나 더 준다).
  const [heldRes, meRes, stRes, botRes] =
    io.pre && io.pre.length === 4 ? io.pre : await env.DB.batch(marketOrderReadStmts(env, uid, pair));
  const held = heldRes.results as PositionRow[];
  const { opp, same } = splitHeld(held, side);
  const effLev = same ? same.leverage : leverage; // 물타기 시 기존 레버리지 고정
  const me = meRes.results[0] as { balance: number; total_volume: number } | undefined;
  const feeRate = vipOf(me?.total_volume ?? 0).rate;
  const bal0 = me?.balance ?? 0;
  const st = stRes.results[0] as (PriceRow & BookRow) | undefined;
  const botVol = botVolMap(botRes.results);
  if (!st || !isOpenCoin(st)) return none('closed'); // 이 행이 진실이다(§ _coins.ts). 커밋 순간은 positionAddStmts 의 가드가 본다
  const est = st.ref_price;

  // 감당 가능 수량으로 목표를 먼저 클램프(부풀린 평단→즉시 강제청산 방지, 기존 로직 유지). 반대 포지션을 줄이는 몫은 증거금이
  // 들지 않으므로 클램프 밖이고, 그걸 다 닫으면 그 증거금도 여는 몫의 가용으로 돌아온다(정밀한 판정은 아래 walking 이 한다).
  const perUnitEst = est / effLev + est * feeRate;
  const reduceCap = opp ? Math.min(size, opp.size) : 0;
  const availEst = bal0 + floorPnL + (opp && size > opp.size ? opp.margin : 0);
  const affordableUnits = perUnitEst > 0 ? Math.max(0, availEst * 0.999) / perUnitEst : 0;
  const target = Math.min(size, reduceCap + affordableUnits);
  if (target <= EPS) return none('margin');

  // ── 2) 위에서 함께 읽어온 봇 사다리를 메모리에서 walking(청크마다 왕복하지 않는다). 사다리가 끝나면 거기서 멈춘다
  //        (§ 위 "호가에 있는 물량만" — 봇이 잔량을 받아 주는 합성 흡수는 없다). ──
  const book = parseBook(st.book_json);
  type MemFill = { level: BookLevel; makerUserId: string; price: number; size: number };
  const planned: MemFill[] = [];
  let remaining = target;
  for (const level of makerLevels(book, openMakerSide, limitPrice).slice(0, MAKER_SNAPSHOT_LIMIT)) {
    if (remaining <= EPS) break;
    const take = Math.min(remaining, level.size);
    if (take <= EPS) continue;
    planned.push({ level, makerUserId: book.owner, price: level.price, size: take });
    remaining -= take;
  }

  // ── 3) 가용 증거금 안에서 정밀 정산(사다리를 위로 갈수록 가격이 올라 실제 비용이 est 추정보다 크므로
  //        마지막 체결은 감당 가능한 만큼만 잘라낸다). 봇별 정산·소비할 실제 호가·OHLC 를 함께 누적.
  //  ⚠ budget 은 가용의 딱 100% 가 아니라 아주 살짝 아래로 둔다 — 감당분에 정확히 맞추면 아래 차감의
  //     원자 가드(balance - 총비용 >= -floorPnL)가 부동소수 오차로 실패해 체결이 통째로 0 이 된다. ──
  // 줄이는 몫(rX)과 여는 몫(oX)을 따로 센다. 줄이는 몫은 감당 제약이 없고(환급), 여는 몫은 가용(budget) 안에서만.
  // ⚠ 사다리는 아직 안 깎는다 — 시작 손실 때문에 여는 수량을 줄여 다시 셀 수 있다. 확정된 hits 만 아래에서 먹는다.
  const dir = isLong ? 1 : -1;
  const dirOpp = opp?.side === 'long' ? 1 : -1;
  const walk = (openCap: number) => {
    let reduceLeft = reduceCap;
    let rFilled = 0;
    let rCost = 0;
    let rPnl = 0;
    let rFee = 0;
    // 여는 몫의 가용 — 반대 포지션이 없으면 지금 가용, 있으면 그걸 다 닫은 순간 다시 잰다(아래).
    let budget = opp ? 0 : (bal0 + floorPnL) * (1 - 1e-6);
    let budgetReady = !opp;
    let oFilled = 0;
    let oCost = 0;
    let oFee = 0;
    let spent = 0;
    let marginCut = false; // 가용이 사다리보다 먼저 끝났나(못 채운 이유 구분용)
    const hits: { f: MemFill; size: number }[] = [];
    for (const f of planned) {
      let left = f.size;
      if (reduceLeft > EPS) {
        const t = Math.min(left, reduceLeft);
        rFilled += t;
        rCost += f.price * t;
        rPnl += (f.price - opp!.entry_price) * t * dirOpp;
        rFee += f.price * t * feeRate;
        hits.push({ f, size: t });
        reduceLeft -= t;
        left -= t;
        if (left <= EPS) continue;
      }
      if (!budgetReady) {
        // 반대 포지션을 다 닫았다(reduceLeft 소진 + 이 단계에 물량이 남음) — 여는 몫의 가용 = 지금 가용 + 돌려받는 증거금 +
        // (실현손익 − 그 몫이 가용에 이미 들어 있던 미실현) − 청산 수수료.
        if (rFilled < opp!.size - sizeEps(opp!.size)) break; // (size < opp.size 면 여기 오지 않는다 — 방어)
        const cutUpnl = (est - opp!.entry_price) * opp!.size * dirOpp;
        // ⚠ 여유는 **각 항의 크기**에 비례해 뺀다 — 실현손익과 미실현이 둘 다 크고 서로 상쇄되면(1e20 수량 등) 합에 비례한 여유로는
        // 부동소수 오차를 못 덮어 아래 크로스 가드가 매번 실패한다(같은 주문을 다시 내도 계속 "겹쳤습니다").
        const terms = [bal0, floorPnL, opp!.margin, rPnl, cutUpnl, rFee];
        budget = terms[0] + terms[1] + terms[2] + terms[3] - terms[4] - terms[5] - 1e-6 * terms.reduce((a, v) => a + Math.abs(v), 0);
        budgetReady = true;
      }
      const perUnit = f.price / effLev + f.price * feeRate;
      let sz = left;
      if (sz > openCap - oFilled) {
        marginCut = true;
        sz = openCap - oFilled;
      }
      if (spent + sz * perUnit > budget) {
        marginCut = true;
        const afford = (budget - spent) / perUnit;
        if (afford <= EPS) break;
        sz = Math.min(sz, afford);
      }
      if (sz <= EPS) break;
      spent += sz * perUnit;
      oFilled += sz;
      oCost += f.price * sz;
      oFee += f.price * sz * feeRate;
      hits.push({ f, size: sz });
      if (sz < left - EPS) break; // 가용 소진 — 여기서 멈춤
    }
    return { rFilled, rCost, rFee, oFilled, oCost, oFee, budget, marginCut, hits };
  };
  // 체결 뒤의 가격(§ userImpact) — 상폐가 예약된 코인은 그대로다.
  const moveOf = (w: ReturnType<typeof walk>): PriceMove => {
    const q = w.rFilled + w.oFilled;
    return moveBy(st, st.delist_at == null && q > EPS ? userImpact(est, (w.rCost + w.oCost) / q, dir, q, netOf(held)) : 0);
  };
  // 시작 손실(§ 위) — 걸리면 여는 수량 상한을 이분 탐색한다(사다리 위의 순수 계산).
  const tooDeep = (x: ReturnType<typeof walk>) =>
    x.oFilled > EPS && x.oCost / effLev / 2 + x.oFee + Math.max(0, dir * (x.oCost - moveOf(x).ref * x.oFilled)) > x.budget;
  let w = walk(Infinity);
  if (tooDeep(w)) {
    let lo = 0;
    let hi = w.oFilled;
    for (let i = 0; i < 40; i++) {
      const mid = (lo + hi) / 2;
      if (tooDeep(walk(mid))) hi = mid;
      else lo = mid;
    }
    w = walk(lo);
  }
  const { rFilled, rCost, rFee, oFilled, oCost, oFee, marginCut } = w;
  const filled = rFilled + oFilled;
  if (filled <= EPS) return none(marginCut ? 'margin' : 'liquidity');
  let openPx = 0;
  let high = 0;
  let low = Infinity;
  let lastPx = est;
  const makerFills = new Map<string, BotFill>();
  const settled: { price: number; size: number }[] = []; // 체결 테이프에 찍을 실제 체결들(가격대별)
  for (const { f, size: sz } of w.hits) {
    if (openPx === 0) openPx = f.price;
    high = Math.max(high, f.price);
    low = Math.min(low, f.price);
    lastPx = f.price;
    addBotFill(makerFills, f.makerUserId, f.price * sz, sz);
    settled.push({ price: f.price, size: sz });
    f.level.size -= sz; // 실제 사다리 물량 소비(참조라 그대로 book 에 반영된다)
  }
  // 요청을 다 못 채웠으면 그 이유 — 사다리가 먼저 끝났으면 호가 물량, 아니면 증거금 한도(감당 클램프 포함).
  const short: 'liquidity' | 'margin' | undefined =
    filled >= size - sizeEps(size) ? undefined : !marginCut && remaining > EPS ? 'liquidity' : 'margin';

  const cost = rCost + oCost;
  const avgPrice = cost / filled;
  const net = opp && rFilled > EPS ? netCutOf(opp, rFilled, rCost) : null;
  const opens = oFilled > EPS;
  const openMargin = oCost / effLev; // Σ(price*size)/effLev
  const move = moveOf(w);
  const now = Date.now();

  // ── 4) 한 batch 로 적용 — [반대 포지션 선점 + 가드] → [잔고(여는 몫이 있으면 크로스 가드 + 가드)] 가 맨 앞이다. 읽은 뒤 잔고·
  //        포지션이 바뀌어(동시 폴링의 트리거 체결·강제청산·다른 탭의 청산 등) 가드에 걸리면 통째로 되돌려지고 사유를 돌려준다 —
  //        호출부가 "호가가 없어서"로 오해하지 않게. target 을 이미 감당분으로 잘랐으니 보통은 통과한다. ──
  const stmts: D1PreparedStatement[] = [];
  if (net) stmts.push(positionClaimStmt(env, uid, opp!, net.cut), guardStmt(env));
  const reduceCash = net ? net.cut.margin + net.pnl - rFee : 0;
  const delta = reduceCash - (opens ? openMargin + oFee : 0);
  if (opens) {
    // 크로스 가드: 잔고 + delta >= −(줄인 뒤의 미실현). 줄인 몫의 미실현은 실현돼 잔고로 들어가므로 floor 에서 뺀다.
    const floorAfter = floorPnL - (net ? netCutUpnl(net, est) : 0);
    stmts.push(env.DB.prepare('UPDATE users SET balance=balance+? WHERE id=? AND balance+? >= ?').bind(delta, uid, delta, -floorAfter), guardStmt(env));
  } else {
    stmts.push(env.DB.prepare('UPDATE users SET balance=balance+? WHERE id=?').bind(delta, uid));
  }
  // 소비한 사다리를 best-effort 로 되쓴다(그 사이 재호가가 있었으면 0행이어도 무방 — 봇은 무한 유동성이라
  // 환불/재시도 없이 체결은 그대로 성립. 이 best-effort 가 예전 claim-실패-스핀 정체를 없앤 그 원칙이다).
  stmts.push(bookWriteStmt(env, pair, book, st.book_version));
  if (opens) {
    stmts.push(
      ...positionAddStmts(env, { uid, symbol: pair, side, price: oCost / oFilled, size: oFilled, leverage: effLev, margin: openMargin, stopLoss: sl, takeProfit: tp, now }),
    );
  }
  // 체결 테이프는 **walking 한 가격대별로 여러 줄**(§ userTapeStmt) — 예전엔 1건으로 집계해서 큰
  // 시장가가 "한 줄에 몇 백만 개"로 찍혔다. 봇 상대라 counterparty 는 표시용. 줄이는 몫·여는 몫 모두 같은 방향의 테이커다.
  const prints = splitPrints(settled);
  stmts.push(userTapeStmt(env, pair, prints, isLong ? 'buy' : 'sell', now));
  stmts.push(userImpactStmt(env, pair, move, filled));
  stmts.push(...candleUpsertStmts(env, pair, { open: openPx, high, low, close: roundOx(lastPx), volume: filled, ...sideVol(isLong ? 'buy' : 'sell', filled) }, now));
  if (net) {
    stmts.push(
      orderRowStmt(env, uid, pair, opp!.side, net.price, net.cut.size, opp!.leverage, 'close', net.pnl, now),
      ...feeAccrualStmts(env, uid, pair, 'close', rCost, feeRate, rFee, now, prints.length),
    );
  }
  if (opens) {
    stmts.push(
      orderRowStmt(env, uid, pair, side, oCost / oFilled, oFilled, effLev, 'open', null, now),
      ...feeAccrualStmts(env, uid, pair, 'open', oCost, feeRate, oFee, now, prints.length),
    );
  }
  stmts.push(...(await botFillStmts(env, pair, makerFills, openMakerSide, now, botVol)));
  if (extra) stmts.push(...extra(filled));
  // 응답용 읽기는 **맨 끝**에(§ FillIO.tail — 위 가드들보다 뒤라 판정에 끼지 않고, 쓰기 직후의 상태를 본다).
  const tailAt = stmts.length;
  if (io.tail) stmts.push(...io.tail);
  const res = await guardedBatchResults(env, stmts);
  if (!res) return none(net ? 'changed' : 'margin');
  return {
    filled,
    avgPrice,
    mark: move.ref,
    short,
    reduced: net?.cut.size ?? 0,
    opened: oFilled,
    closedSide: net ? opp!.side : null,
    tail: io.tail ? res.slice(tailAt) : null,
  };
}

/**
 * OX 포지션을 봇 호가창에 walking 매칭해 청산한다(시장가 청산·지정가 청산·SL/TP 공용의 핵심).
 * ⚠ 예전엔 OX 청산이 호가창을 무시하고 `fetchPrice`(ref) 한 값에 **전량** 정산돼, 매물이 없어도(호가창이
 * 얇아도) 전 물량이 즉시 청산되는 버그가 있었다. 이제 진입(matchMarketOxOrder)과 대칭으로 **있는 물량만**
 * 실제 호가 가격에 청산하고, 매물이 부족하면 그만큼만(부분) 청산하고 나머지는 포지션에 남긴다(시장가도 마찬가지 —
 * 사다리 너머를 받아 주는 합성 유동성은 없다, 2026-10-02).
 * - limitPrice=null : 시장가 청산(가격 제한 없이 walking).
 * - limitPrice!=null: 지정가 청산(그 가격보다 불리하게는 체결 안 함 — 롱 청산은 ≥limit 매수호가만 소비).
 * - pending!=null   : 지정가 청산의 대기 주문(pending_orders) — 체결분만큼 줄이거나(부분) 삭제(완료).
 * ⚠⚠ 포지션(과 대기 주문)을 **읽은 그대로일 때만** 줄이고 그때만 환급한다(batch 안의 선점 + 가드, 2026-10-01).
 * 예전엔 환급을 조건 없이 batch 에 넣어서, 같은 포지션을 동시에 청산하면(폴링·cron·연타) 환급이 요청 수만큼 됐다(감사).
 * PnL·증거금 환급은 실제 체결가(가중평균) 기준. 반환: { filled, avgPrice } — 0 이면 호가가 없거나 그 사이 바뀌었다(`changed`).
 */
async function closePositionAgainstBook(
  env: Env,
  uid: string,
  pos: PositionRow,
  closeSize: number,
  limitPrice: number | null,
  pending: PendingRow | null,
  aggressor: Aggressor = 'user',
  io: FillIO = {},
): Promise<{ filled: number; avgPrice: number; mark?: number; changed?: boolean; tail?: D1Result[] | null }> {
  const pair = pos.symbol; // 페어는 포지션 행에서 온다(호출부가 따로 넘기지 않는다)
  const closeTaker = pos.side === 'long' ? 'short' : 'long'; // 청산 방향(롱 청산=매도=short, 봇 매수호가 소비)
  const userSide: 'buy' | 'sell' = pos.side === 'long' ? 'sell' : 'buy'; // 유저가 실제로 사고파는 방향(롱 청산=매도)
  const tapeSide = takerSideOf(userSide, aggressor); // ⚠ 체결내역 라벨만 aggressor 로 뒤집힌다(장부는 userSide)
  const makerSide: 'buy' | 'sell' = closeTaker === 'long' ? 'sell' : 'buy';
  const dir = pos.side === 'long' ? 1 : -1;
  const marginPerUnit = pos.size > EPS ? pos.margin / pos.size : 0;
  // ── 1) 요율(이 청산 전체에 한 번만 확정 — 청크마다 다시 읽으면 체결 도중 등급이 바뀔 수 있다) · 봇 사다리(기준가·적정가와 같은
  //        한 행) · 봇 거래대금을 **batch 한 번**에 읽는다(2026-11-20, § matchMarketOxOrder 같은 이유 — DB 왕복 셋 → 하나).
  //        사다리는 스냅샷으로 메모리에서 walking 한다(청크마다 왕복하지 않는다). 호출자가 미리 읽었으면 그걸 쓴다(§ FillIO.pre). ──
  const [meRes, stRes, botRes] = io.pre && io.pre.length === 3 ? io.pre : await env.DB.batch(closeReadStmts(env, uid, { pair }));
  const closeFeeRate = vipOf((meRes.results[0] as { total_volume?: number } | undefined)?.total_volume ?? 0).rate;
  const st = stRes.results[0] as (PriceRow & BookRow) | undefined;
  const botVol = botVolMap(botRes.results);
  if (!st || !isOpenCoin(st)) return { filled: 0, avgPrice: 0 }; // 상폐된 코인 — 포지션은 정산가로 정산된다(§ _trading settleDelisted)
  const est = st.ref_price;
  const book = parseBook(st.book_json);

  type MemFill = { level: BookLevel; makerUserId: string; price: number; size: number };
  const planned: MemFill[] = [];
  let remaining = Math.min(closeSize, pos.size);
  // 지정가 청산이면 그 가격보다 불리한 레벨은 makerLevels 가 걸러낸다(롱 청산은 ≥limit 매수호가만 소비).
  for (const level of makerLevels(book, makerSide, limitPrice).slice(0, MAKER_SNAPSHOT_LIMIT)) {
    if (remaining <= EPS) break;
    const take = Math.min(remaining, level.size);
    if (take <= EPS) continue;
    level.size -= take; // 소비 반영(참조)
    planned.push({ level, makerUserId: book.owner, price: level.price, size: take });
    remaining -= take;
  }
  // ⚠ 사다리를 다 먹으면 거기서 멈춘다 — 시장가 청산이든 지정가 청산이든 남은 수량은 포지션에 그대로 남는다
  // (§ 위 "호가에 있는 물량만". 예전엔 시장가 청산만 봇이 잔량을 합성 유동성으로 전부 받아 줬다).

  // ── 2) 메모리에서 정산(청산은 잔고를 환급하므로 감당 제약 없음 — 사다리에서 먹은 만큼 체결). ──
  let filled = 0;
  let cost = 0;
  let pnlTotal = 0;
  let closeFeeTotal = 0;
  let openPx = 0;
  let high = 0;
  let low = Infinity;
  let lastPx = est;
  const closeMakerFills = new Map<string, BotFill>();
  for (const f of planned) {
    filled += f.size;
    cost += f.price * f.size;
    pnlTotal += (f.price - pos.entry_price) * f.size * dir;
    closeFeeTotal += f.price * f.size * closeFeeRate;
    if (openPx === 0) openPx = f.price;
    high = Math.max(high, f.price);
    low = Math.min(low, f.price);
    lastPx = f.price;
    addBotFill(closeMakerFills, f.makerUserId, f.price * f.size, f.size);
  }
  if (filled <= EPS) return { filled: 0, avgPrice: 0 };

  const avgPrice = cost / filled;
  // ⚠ 전량 판정 오차는 **수량 비례**(sizeEps) — 1e15 개를 여러 청크로 walking 하면 합산 오차가 0.1~1 단위로
  // 나와서, 고정 1e-9 로 비교하면 전량을 청산해도 "먼지 잔량"이 남은 것으로 보고 포지션이 안 지워진다
  // (청산 버튼을 눌러도 수량이 0 이 안 됨). 전량이면 증거금도 비율 계산이 아니라 잠긴 전액을 그대로 환급한다
  // (비율 계산의 반올림 손실이 잔고에 남지 않게).
  const fullyClosed = filled >= pos.size - sizeEps(pos.size);
  const marginReleased = fullyClosed ? pos.margin : marginPerUnit * filled;
  // 체결 뒤의 가격(§ userImpact) — 상폐가 예약된 코인은 그대로다. 롱 청산은 매도(−)다.
  const move = moveBy(st, st.delist_at == null ? userImpact(est, avgPrice, -dir, filled, dir * pos.size, aggressor) : 0);
  const now = Date.now();

  // ── 3) 선점(포지션, 지정가 청산이면 대기 주문도) + 가드 → 환급 + 소비 호가 + 테이프 + 기준가/적정가 + 캔들 + 주문기록 +
  //        부기를 **한 batch** 로. 선점이 빗나가면(그 사이 다른 청산·체결이 바꿨으면) 통째로 되돌려진다. ──
  const stmts: D1PreparedStatement[] = [
    positionClaimStmt(env, uid, pos, { size: fullyClosed ? pos.size : filled, margin: marginReleased, full: fullyClosed }),
    guardStmt(env),
  ];
  if (pending) {
    stmts.push(
      filled >= pending.size - sizeEps(pending.size)
        ? pendingClaimStmt(env, pending)
        : // 부분 체결 시각도 함께(재체결 간격 하한 판정용, § PARTIAL_FILL_COOLDOWN_MS) — 같은 1행 UPDATE.
          env.DB.prepare(
            'UPDATE pending_orders SET size = size - ?, last_fill_at = ? WHERE id = ? AND user_id = ? AND size = ? AND limit_price = ?',
          ).bind(filled, now, pending.id, pending.user_id, pending.size, pending.limit_price),
      guardStmt(env),
    );
  }
  stmts.push(env.DB.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').bind(marginReleased + pnlTotal - closeFeeTotal, uid));
  // 소비한 사다리를 best-effort 로 되쓴다(재호가가 끼었으면 0행 — 봇은 무한 유동성이라 체결은 성립).
  stmts.push(bookWriteStmt(env, pair, book, st.book_version));
  // 청산도 walking 한 가격대별로 여러 줄(§ userTapeStmt) — 진입과 같은 규칙.
  const prints = splitPrints(planned.map((f) => ({ price: f.price, size: f.size })));
  stmts.push(userTapeStmt(env, pair, prints, tapeSide, now));
  stmts.push(userImpactStmt(env, pair, move, filled));
  stmts.push(...candleUpsertStmts(env, pair, { open: openPx, high, low, close: roundOx(lastPx), volume: filled, ...sideVol(tapeSide, filled) }, now));
  stmts.push(
    env.DB.prepare('INSERT INTO orders (id,user_id,symbol,side,price,size,leverage,kind,pnl,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').bind(
      crypto.randomUUID(),
      uid,
      pair,
      pos.side,
      avgPrice,
      filled,
      pos.leverage,
      'close',
      pnlTotal,
      now,
    ),
  );
  stmts.push(...feeAccrualStmts(env, uid, pair, 'close', cost, closeFeeRate, closeFeeTotal, now, prints.length));
  stmts.push(...(await botFillStmts(env, pair, closeMakerFills, makerSide, now, botVol))); // 롱 청산이면 유저가 팔고 봇이 산다(makerSide='buy')
  // 응답용 읽기는 **맨 끝**에(§ FillIO.tail).
  const tailAt = stmts.length;
  if (io.tail) stmts.push(...io.tail);
  const res = await guardedBatchResults(env, stmts);
  if (!res) return { filled: 0, avgPrice: 0, changed: true };
  return { filled, avgPrice, mark: move.ref, tail: io.tail ? res.slice(tailAt) : null };
}

/** OX 시장가 청산 — 봇 호가창을 walking 하며 있는 물량만큼만 청산(매물 없으면 부분). order.ts close 액션과
 * SL/TP 발동(§ _trading runTriggers — 스탑-마켓)이 호출한다. `io` = 주문 경로의 왕복 줄이기(§ FillIO). */
export function marketCloseOxPosition(env: Env, uid: string, pos: PositionRow, closeSize: number, io: FillIO = {}) {
  return closePositionAgainstBook(env, uid, pos, closeSize, null, null, 'user', io);
}

/** 방금 INSERT 한 지정가 청산 주문을 바로 매칭한다 — 주문·포지션을 호출자가 이미 손에 쥐고 있어 다시 읽지 않는다(§ order.ts limitClose,
 * 2026-12-09). 아래 matchReduceOnlyOxPending 의 마지막 단계와 같다(대상 포지션이 있는 건 호출자가 확인했다). `io` = § FillIO. */
export function matchReduceOnlyOxKnown(env: Env, p: PendingRow, pos: PositionRow, io: FillIO = {}) {
  return closePositionAgainstBook(env, p.user_id, pos, Math.min(p.size, pos.size), p.limit_price, p, 'user', io);
}

/** OX 지정가 청산(reduce-only) 대기 주문 하나를 봇 호가창에 매칭한다(제출 직후·재호가 sweep·checkTriggers 공용).
 * 청산 대상 포지션이 이미 없으면(전량청산·강제청산됨) 고아 pending 을 정리한다. 반환 = 체결 수량. */
export async function matchReduceOnlyOxPending(env: Env, pendingId: string, aggressor: Aggressor = 'user'): Promise<number> {
  const p = await env.DB.prepare('SELECT * FROM pending_orders WHERE id=?').bind(pendingId).first<PendingRow>();
  if (!p || !isVirtualSymbol(p.symbol) || !p.reduce_only) return 0;
  const pair = p.symbol;
  const posSide = p.side === 'short' ? 'long' : 'short'; // 청산 대상 포지션 방향(주문 side 의 반대)
  const pos = await env.DB.prepare('SELECT * FROM positions WHERE user_id=? AND symbol=? AND side=?')
    .bind(p.user_id, pair, posSide)
    .first<PositionRow>();
  if (!pos) {
    await pendingClaimStmt(env, p).run(); // 청산할 포지션 없음 → 정리(읽은 그대로일 때만)
    return 0;
  }
  return (await closePositionAgainstBook(env, p.user_id, pos, Math.min(p.size, pos.size), p.limit_price, p, aggressor)).filled;
}

/** 대기 중인 전 유저의 OX 지정가(진입·청산)를 봇 호가창에 매칭 — runMarketMaker 가 재호가 직후 호출하므로,
 * 주문 낸 유저가 접속/폴링 중이 아니어도 유동성이 크로스되면 실제 호가 가격에 이어서 체결된다. */
/** ⚠ **이미 부분 체결된** 지정가를 다시 체결하기까지의 최소 간격(2026-08-14, 무료 플랜 전환 ④).
 *
 * 시장이 한 번에 소화 못 하는 큰 지정가는 봇이 재호가할 때마다 조금씩 계속 체결된다 — 합성 유동성은
 * 매 틱 되살아나므로 **영원히** 그렇다. 그런데 그 한 번 한 번이 (포지션+주문+원장+체결테이프+캔들+
 * 봇정산) ~20행짜리 체결 batch 다. prod 실측: 주문 **하나**가 하루 3,000건을 체결해 하루 6만 행을 썼다.
 * 이건 봇 사다리·체결 테이프와 같은 부류의 구조적 낭비다(무한히 반복되는데 아무도 한도를 안 정했다).
 *
 * 한 번에 다 체결되는 보통 주문은 그 자리에서 행이 삭제되므로 이 하한을 **한 번도 만나지 않는다** —
 * 영향을 받는 건 "시장 깊이보다 큰 주문"뿐이고, 그런 주문이 천천히 채워지는 건 실제 시장의 정상 동작이다.
 */
export const PARTIAL_FILL_COOLDOWN_MS = 5_000;

/** ⚠ 한 요청에서 이 sweep 이 실제로 체결시키는 대기 주문 수 상한(2026-09-08, 2026-10-01 에 2 → 1).
 *
 * 체결 하나가 읽기 4 + (선점·포지션·주문·원장·체결테이프·캔들·봇정산) 문장 ~18개짜리 batch 라, 둘이면 그것만으로
 * 무료 플랜의 D1 쿼리 상한(50)에 닿는다 — 넘는 순간 그 뒤 모든 바인딩 호출이 던져지므로 봇 커밋도 응답 생성도 함께 죽어
 * `/api/state?tick=` 이 통째로 500 이 된다. 넘긴 주문은 다음 틱(≈1초 뒤)에 이어서 체결되고, **첫 체결은 항상 우선**이라
 * "방금 낸 주문이 즉시 체결되는 체감"은 그대로 유지된다. ⚠ 세는 건 **실제 체결**이다(예전엔 시도 횟수를 세서, 안 걸리는
 * 주문 둘이 앞에 있으면 걸리는 주문이 영영 차례를 못 받았다) — 안 걸리는 주문은 사다리로 미리 걸러 쿼리도 안 쓴다. */
const MAX_SWEEP_FILLS = 1;

async function sweepRestingOxPendings(env: Env, pair: string, pendings: PendingLite[], book: BotBook): Promise<boolean> {
  const now = Date.now();
  // 지금 사다리에 걸리는 주문만(메모리 판정) — 안 걸리는 주문 때문에 매칭 함수가 주문·포지션·요율·사다리를 다시 읽지 않게.
  const live = pendings.filter((p) => crossesBook(book, p.side, p.price));
  if (live.length === 0) return false;
  let touched = false;
  let fills = 0;
  // 이미 부분 체결된 주문이 하나라도 있으면 예산을 확인한다(없으면 조회조차 안 한다 — 흔한 경로가 공짜).
  const nibbling = live.some((p) => p.last_fill_at != null);
  const throttled = nibbling && (await autoWritesBlocked(env, 'nibble'));
  // 첫 체결(아직 한 번도 안 채워진 주문)을 앞세운다 — 상한에 걸려 미뤄지는 건 "이미 조금씩 채워지는 중"인 쪽이어야 한다.
  // 그다음은 지정가 청산(reduce-only) 먼저 — 원웨이에서 같은 가격의 "포지션 덮는 청산 줄 + 넘치는 진입 줄"(§ order.ts placeLimitLegs)은
  // 청산 줄이 먼저 체결돼야 뒤집기(롱→숏)가 된다(진입 줄이 먼저면 그게 포지션을 줄여 청산 줄이 고아가 된다).
  const rank = (p: PendingLite) => (p.last_fill_at == null ? 0 : 2) + (p.reduce_only ? 0 : 1);
  for (const p of [...live].sort((a, b) => rank(a) - rank(b))) {
    if (fills >= MAX_SWEEP_FILLS) break; // 나머지는 다음 틱에서(§ MAX_SWEEP_FILLS)
    // ⚠ 첫 체결은 절대 늦추지 않는다(last_fill_at == null) — 유저가 방금 낸 주문이 즉시 체결되는 체감은
    // 이 사이트가 여러 번 튜닝해온 핵심이다. 하한은 **재체결**에만 건다.
    if (p.last_fill_at != null) {
      if (throttled) continue; // 오늘 예산이 위험 — 재체결만 쉰다(신규 주문·청산·강제청산은 그대로)
      if (now - p.last_fill_at < PARTIAL_FILL_COOLDOWN_MS) continue;
    }
    try {
      // ⚠ 여기서 체결되는 주문은 **이미 걸려 있던**(resting) 유저 지정가다 — 그걸 덮친 건 방금 깔린 봇
      // 호가이므로 taker 는 봇이고 유저는 maker 다. 그래서 체결내역 라벨은 유저 방향의 **반대**로 찍힌다
      // (실제 거래소도 그렇다: 내 매수 지정가가 시장가 매도에 채워지면 그 체결은 '매도'로 뜬다).
      touched = true; // 매칭을 시도한 순간부터 사다리·대기목록 스냅샷은 못 믿는다(호출자가 다시 읽는다)
      const got = p.reduce_only ? await matchReduceOnlyOxPending(env, p.id, 'bot') : await matchLimitPendingAgainstBook(env, p.id, 'bot');
      if (got > EPS) fills++;
    } catch (e) {
      // 한 건 실패해도 나머지는 계속 — 다음 틱에서 재시도. batch 는 통째로 롤백되므로 반쯤 반영된 상태는 없다.
      console.error(`[sweep] ${pair} pending=${p.id}`, e instanceof Error ? e.message : e);
    }
  }
  return touched;
}
