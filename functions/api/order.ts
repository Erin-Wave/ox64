import {
  type Ctx,
  bad,
  json,
  safe,
  missingEnv,
  getSession,
  isSymbol,
  isVirtualSymbol,
  fetchPrice,
  fetchBook,
  takeSideOf,
  walkBook,
  loadState,
  unrealizedTotal,
  feeRateOf,
  feeAccrualStmts,
  repeatModeOf,
  effectiveCooldownMs,
  MIN_CONTINUOUS_COOLDOWN_MS,
  clampOrderSize,
  sizeEps,
  roundVirtual,
  virtualTick,
  KRW_SYMBOLS,
  quoteOf,
  balColOf,
  NO_MARK_MSG,
  positionClaimStmt,
  claimThenSettle,
  guardStmt,
  guardedBatch,
  heldPositions,
  splitHeld,
  planRealEntry,
  entryNotice,
  qtyText,
  unrealizedOf,
  vipOf,
  stateReadStmts,
  parseStateRows,
  guardedBatchResults,
  type D1Result,
  type D1PreparedStatement,
  type Env,
  type PositionRow,
  type PendingRow,
  type ConditionalRow,
} from '../_shared';

import { checkTriggers, scanTriggers, POLL_FILL_Q, ACTION_FILL_Q } from '../_trading';
import { autoWritesBlocked } from '../_budget';
import { DELISTED_MSG, coinOpenGuardStmt, entryRefusal } from '../_coins';

const ENTRY_BLOCKED_MSG =
  '오늘 서버 사용량이 무료 한도의 안전선에 닿아 새 진입을 잠시 멈췄습니다. 청산·취소·SL/TP 는 그대로 됩니다. 한국시간 오전 9시에 풀립니다.';
import {
  matchLimitPendingAgainstBook,
  matchMarketOxOrder,
  marketCloseOxPosition,
  matchReduceOnlyOxPending,
  crossingOxPendings,
  marketOrderReadStmts,
  closeReadStmts,
  matchReduceOnlyOxKnown,
  parseBook,
} from './spot';

const SLTP_MSG = 'SL/TP 값이 올바르지 않습니다 (롱: 손절가 < 현재가 < 익절가, 숏은 반대)';
/** 선점(compare-and-swap)이 빗나갔을 때 — 그 사이 다른 체결·청산·수정이 같은 행을 바꿨다. 최신 상태를 보고 다시 하면 된다. */
const CHANGED_MSG = '방금 다른 체결·청산과 겹쳤습니다 — 최신 상태를 확인하고 다시 시도해 주세요';
/** 유저 한 명의 대기 지정가·조건부 주문 상한(각각). 매 평가가 걸린 주문 수만큼 일을 하므로(요청당 D1 쿼리 50 — §6)
 * 끝없이 쌓이면 그 유저의 폴링·주문이 통째로 실패하고 cron sweep 까지 끌고 내려간다(감사). */
const MAX_OPEN_ORDERS = 20;

/**
 * POST /api/order
 *   { action: 'open',       symbol, side, size, leverage, stopLoss?, takeProfit? }
 *   { action: 'close',      positionId, size? }   // size 생략/전체수량=전량 청산, 그보다 작으면 부분 청산
 *   { action: 'limitOpen',  symbol, side, size, leverage, limitPrice, stopLoss?, takeProfit? }
 *   { action: 'limitRange', symbol, side, size(총 수량), leverage, startPrice, endPrice, count(2~20), stopLoss?, takeProfit? }  // 분할 지정가
 *   ⚠ 원웨이 모드 — 반대 포지션이 있으면 진입 주문은 그걸 먼저 줄인다(§ _shared planRealEntry · placeLimitLegs)
 *   { action: 'cancelLimit', pendingId }
 *   { action: 'setSlTp',    positionId, stopLoss: number|null, takeProfit: number|null }
 *
 * 체결가는 클라이언트가 아니라 **서버가 바이낸스에서 직접** 받아 사용한다.
 * 잔고/증거금/손익 계산·검증도 전부 서버에서 → 클라 조작 무의미.
 */
export function onRequestPost({ request, env }: Ctx): Promise<Response> {
  return safe(() => handle(request, env));
}

// long: stopLoss < 기준가 < takeProfit / short: stopLoss > 기준가 > takeProfit
function validSlTp(side: string, ref: number, stopLoss: number | null, takeProfit: number | null): boolean {
  if (stopLoss != null) {
    if (!isFinite(stopLoss) || stopLoss <= 0) return false;
    if (side === 'long' ? stopLoss >= ref : stopLoss <= ref) return false;
  }
  if (takeProfit != null) {
    if (!isFinite(takeProfit) || takeProfit <= 0) return false;
    if (side === 'long' ? takeProfit <= ref : takeProfit >= ref) return false;
  }
  return true;
}
function num(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}
/** 주문 수량 형식 검증 — **양수·유한(=숫자로 읽히는가)만** 본다. ⚠ 상한 초과는 여기서 거부하지 않는다
 * (예전엔 `size > MAX_ORDER_SIZE` 를 "수량 오류"로 반환해서, 자릿수를 길게 넣은 입력이 곧 에러가 되어
 * 주문 자체가 안 되는 것처럼 보였다) — 파싱 시점에 `clampOrderSize` 로 잘라 넘기고, 실제 한도는
 * 증거금 가드가 "증거금이 부족합니다"로(OX 는 감당 가능 수량 클램프로) 판정한다. */
function badSize(size: number): boolean {
  return !(size > 0) || !isFinite(size);
}

/** "증거금이 부족합니다" 를 **행동 가능한** 문구로 — 지금 이 가격·레버리지로 살 수 있는 최대 수량을
 * 같이 알려준다. 수량 칸에 자릿수를 크게 넣으면(888…888) 이제 "수량 오류" 가 아니라 이 메시지가
 * 뜨는데, 얼마면 되는지까지 보여야 유저가 바로 고칠 수 있다. 식·여유(0.1%)는 클라 슬라이더
 * (OrderPanel.applyPct)와 동일하다 — 1개당 드는 돈 = 가격/레버리지 + 가격×수수료율. */
function noMarginMsg(available: number, price: number, leverage: number, feeRate: number): string {
  const costPerUnit = price / leverage + price * feeRate;
  const max = costPerUnit > 0 ? (available * 0.999) / costPerUnit : 0;
  if (!(max > 0) || !isFinite(max)) return '증거금이 부족합니다';
  // 유효숫자 8자리(반올림 오차 1e-8 상대 → 위 0.1% 여유 안에 묻힌다), 아주 큰 값은 지수 표기.
  const n = max >= 1e15 ? max.toExponential(4) : String(Number(max.toPrecision(8)));
  return `증거금이 부족합니다 (최대 약 ${n} 개)`;
}

// 시장가가 요청 수량을 다 못 채웠거나 반대 포지션을 줄였을 때의 안내(`notice`)는 § _shared entryNotice — 에러가 아니다.
// ⚠ 시장가는 **호가에 있는 물량만** 체결한다(2026-10-02, § spot.ts "호가에 있는 물량만" · § _shared fetchBook). 안내가 없으면
// 1e20 개를 눌렀는데 75 개만 들어간 걸 알 방법이 없다.
function closeShortNotice(requested: number, filled: number, left: number): string | undefined {
  if (filled >= requested - sizeEps(requested)) return undefined;
  return `호가 물량이 부족해 ${qtyText(filled)} 개만 청산됐습니다 — 남은 ${qtyText(left)} 개는 포지션에 그대로 있습니다`;
}
const NO_BOOK_MSG = '호가를 받지 못했습니다 — 잠시 후 다시 시도해 주세요';
/** 진입 batch 가 가드에 걸렸다 — 그 사이 잔고가 바뀌었거나(증거금 부족) 다른 주문이 반대 포지션을 열었다(원웨이 가드, § _shared positionAddStmts). */
const RACE_MSG = '증거금이 부족하거나 방금 다른 주문과 겹쳤습니다 — 최신 상태를 확인하고 다시 시도해 주세요';

/** 지정가 한 줄(가격·수량). */
interface Leg {
  price: number;
  size: number;
}

/** 분할 지정가 다리 간격의 하한 — 가격의 0.1%(또는 호가 단위 중 큰 쪽). 이보다 촘촘하면 다리가 사실상 한 가격이라 나눌 의미가 없다. */
const RANGE_STEP_FRAC = 0.001;

/** 분할 수 자동 결정(2026-11-02, "분할 수는 입력받지 말고 시작가·끝가로 역계산" 요청) — 유저는 시작가·끝가·수량만 넣는다.
 * 다리 간격이 max(호가 단위, 가격의 0.1%) 이상이 되도록 `범위 ÷ 간격 + 1`건, 상한은 남은 대기 주문 자리(slots).
 * 클라(OrderPanel autoSplitCount)가 같은 식으로 미리보기를 보여주지만 **결정은 여기서** 한다(남은 자리를 정확히 아는 쪽). */
function autoRangeCount(start: number, end: number, tick: number, slots: number): number {
  const lo = Math.min(start, end);
  const step = Math.max(tick, lo * RANGE_STEP_FRAC);
  const n = step > 0 ? Math.floor(Math.abs(end - start) / step + 1e-9) + 1 : 1;
  return Math.max(1, Math.min(MAX_OPEN_ORDERS, slots, n));
}

/** 분할 지정가의 다리 — 시작가→끝가를 count 등분(양 끝 포함)하고 총 수량을 균등 분배한다. 가격은 호가 단위에 맞춘다 — 가상 코인은
 * 유효숫자 4자리(roundVirtual), 실제 코인은 클라가 보낸 그 코인의 소수 자릿수(`tickDp`, 없으면 반올림 없이 나눗셈 먼지만 턴다).
 * 반올림으로 같은 가격이 된 다리는 하나로 합친다(같은 가격 두 줄은 의미가 없다). count 1 = 시작가 한 줄. */
function rangeLegs(start: number, end: number, count: number, total: number, isOx: boolean, tickDp: number | null): Leg[] {
  const per = total / count;
  const byPrice = new Map<number, number>();
  for (let i = 0; i < count; i++) {
    const raw = count > 1 ? start + ((end - start) * i) / (count - 1) : start;
    const price = isOx ? roundVirtual(raw) : tickDp != null ? Number(raw.toFixed(tickDp)) : Number(raw.toPrecision(12));
    if (!(price > 0)) continue;
    byPrice.set(price, (byPrice.get(price) ?? 0) + per);
  }
  return [...byPrice].map(([price, size]) => ({ price, size }));
}

/** 지정가 배치(placeLimitLegs)의 읽기 — 대기 주문 수 + 이 포지션에 이미 걸린 지정가 청산 합 · 그 지갑 잔고 · 전 포지션 · (가상 코인이면) 사다리.
 * 한 batch 로(순서 = parseLimitReads). 주문 경로는 이걸 트리거 점검의 읽기 batch 에 같이 싣는다(§ _trading TriggerScan.extra, 2026-12-09 —
 * 예전엔 집계 → 사다리 → 잔고·포지션을 차례로 읽어 DB 를 세 번 더 오갔다. DB 는 서울, 함수는 접속한 엣지라 왕복 한 번이 50~200ms). */
function limitReadStmts(env: Env, uid: string, symbol: string, side: string, withBook = isVirtualSymbol(symbol)): D1PreparedStatement[] {
  const col = balColOf(symbol);
  const stmts = [
    env.DB.prepare(
      'SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN symbol = ? AND side = ? AND reduce_only = 1 THEN size END), 0) AS reserved FROM pending_orders WHERE user_id = ?',
    ).bind(symbol, side, uid),
    env.DB.prepare(`SELECT ${col} AS bal FROM users WHERE id = ?`).bind(uid),
    env.DB.prepare('SELECT * FROM positions WHERE user_id = ? ORDER BY opened_at').bind(uid),
  ];
  if (withBook) stmts.push(env.DB.prepare('SELECT book_json FROM spot_bot_state WHERE id = ?').bind(symbol));
  return stmts;
}
interface LimitReads {
  agg: { n: number; reserved: number } | null;
  /** 그 지갑 잔고(계정 행이 없으면 null) */
  bal: number | null;
  /** 전 포지션(오래된 순) */
  mine: PositionRow[];
  /** 사다리 행의 book_json — 안 읽었으면 undefined, 행이 없으면 null */
  bookJson: string | null | undefined;
}
function parseLimitReads(r: D1Result[]): LimitReads {
  const user = r[1].results[0] as { bal: number | null } | undefined;
  return {
    agg: (r[0].results[0] as { n: number; reserved: number } | undefined) ?? null,
    bal: user ? (user.bal ?? 0) : null,
    mine: r[2].results as PositionRow[],
    bookJson: r.length > 3 ? ((r[3].results[0] as { book_json: string | null } | undefined)?.book_json ?? null) : undefined,
  };
}

/**
 * 지정가 다리들을 건다(단일 지정가 = 다리 1개, 분할 지정가 = 여러 개).
 * ⚠⚠ 원웨이: 반대 포지션이 있으면 그걸 덮는 몫은 **지정가 청산(reduce-only, 증거금 0)** 으로, 넘치는 몫만 증거금을 잠그는 진입
 * 주문으로 건다 — 롱을 들고 숏 지정가를 거는 건 "청산 예약"이지 새 위험이 아니다(전량 증거금을 잠그면 증거금을 다 쓴 롱을
 * 지정가로 정리할 수 없다). 덮을 수 있는 양 = 포지션 − 이미 걸린 지정가 청산(limitClose 와 같은 규칙).
 * 덮는 몫은 **먼저 체결될 다리부터**(매수는 높은 가격, 매도는 낮은 가격) 배정하고, 같은 가격에선 청산 줄을 먼저 넣는다(rowid 순 =
 * 평가 순). 평가 쪽도 reduce-only 를 먼저 본다(§ _trading runTriggers · spot sweepRestingOxPendings) — 진입 줄이 먼저 체결되면
 * 그 줄이 포지션을 줄여 버려 청산 줄이 고아가 되고, 뒤집기(롱→숏)가 평탄으로 끝난다.
 * 체결 시점에 포지션이 바뀌어 있어도 안전하다: 진입 줄은 체결 때 다시 넷팅하고(§ _shared planRealEntry 등), 청산 줄은 대상이
 * 없으면 정리된다. 반환: 실패 사유(문자열) 또는 { notice, tail }(tail = 인자 tail 의 결과 — 주문 batch 가 커밋됐을 때만).
 */
async function placeLimitLegs(
  env: Env,
  uid: string,
  marks: Record<string, number>,
  symbol: string,
  side: string,
  leverage: number,
  /** 다리 목록, 또는 남은 대기 주문 자리 수를 받아 다리를 만드는 함수(분할 지정가 — 분할 수를 자리에 맞춰 자동으로 정한다). */
  legsOf: Leg[] | ((slots: number) => Leg[] | string),
  stopLoss: number | null,
  takeProfit: number | null,
  /** 호출자가 읽은 limitReadStmts 의 결과 — ⚠ 읽은 뒤 이 요청이 아무것도 안 썼어야 한다(§ TriggerScan.extra). */
  pre: LimitReads,
  /** 주문 batch **맨 끝**에 붙일 읽기(§ _shared stateReadStmts) — 결과 = 반환의 `tail`(쓰기 직후의 계정 상태, 응답용). */
  tail?: D1PreparedStatement[],
): Promise<string | { notice?: string; tail?: D1Result[] | null }> {
  const col = balColOf(symbol);
  const name = (s: string) => (s === 'long' ? '롱' : '숏');
  // 대기 주문 수 + 이 포지션에 이미 걸린 지정가 청산 합(§ limitReadStmts)
  const agg0 = pre.agg;
  if ((agg0?.n ?? 0) >= MAX_OPEN_ORDERS) return `대기 주문은 ${MAX_OPEN_ORDERS}개까지입니다`;
  let legs: Leg[];
  if (typeof legsOf === 'function') {
    // 남은 자리 = 상한 − 지금 걸린 주문. 이 코인에 포지션이 있으면 1자리 남긴다 — 반대 포지션을 덮는 다리 하나가 청산 줄 + 진입 줄로
    // 쪼개질 수 있다. ⚠ 방향과 무관하게 "포지션이 있으면"으로 판정하는 이유: 주문 패널 미리보기(OrderPanel autoSplitCount)는 롱/숏 중
    // 무엇을 누를지 모르는 채로 분할 수를 보여주므로, 같은 규칙이어야 화면에 보인 건수와 실제 건수가 같다.
    const held = pre.mine.filter((p) => p.symbol === symbol);
    const slots = MAX_OPEN_ORDERS - (agg0?.n ?? 0) - (held.length > 0 ? 1 : 0);
    if (slots < 1) return `대기 주문은 ${MAX_OPEN_ORDERS}개까지입니다 (지금 ${agg0?.n ?? 0}개)`;
    const built = legsOf(slots);
    if (typeof built === 'string') return built;
    legs = built;
  } else legs = legsOf;
  if (legs.length === 0) return '수량 오류';
  const byFillOrder = [...legs].sort((a, b) => (side === 'long' ? b.price - a.price : a.price - b.price));

  // ⚠⚠ 가상 코인: **지금 크로스되는 몫은 즉시 체결**(IOC)하고 나머지만 대기로 건다 — 실제 거래소의 marketable 지정가와 같다.
  // 대기 줄로 먼저 넣으면 다음 봇 틱에서 "유저 지정가 = 벽" 규칙(§ spot pickWalls)이 기준가를 그 지정가까지 밀어, 시장가보다 훨씬
  // 불리한 **자기 지정가**에 흡수 체결됐다(현재가 1.57 에 1.644 매수 지정가 → 1.644 체결, 로컬 재현). 즉시 체결은 시장가 매칭에
  // 가격 상한만 둔 것이라 원웨이 넷팅(반대 포지션 먼저)·크로스 증거금 판정이 시장가와 똑같다. ⚠ 한 요청엔 **가장 먼저 체결될 다리
  // 하나만**(체결 하나가 쿼리 ~25, §6) — 분할 지정가가 현재가를 넘나들면 나머지 크로스 다리는 대기로 들어가 자기 지정가에 체결된다.
  let iocNote: string | undefined;
  let firstDone = false;
  if (isVirtualSymbol(symbol)) {
    const first = byFillOrder[0];
    // 사다리는 미리 읽은 것으로 판정한다(크로스 판정만 — 실제 매칭은 matchMarketOxOrder 가 사다리를 새로 읽는다)
    const known = pre.bookJson !== undefined ? { [symbol]: parseBook(pre.bookJson) } : undefined;
    const crossing = await crossingOxPendings(env, [{ id: 'ioc', symbol, side, limit_price: first.price } as PendingRow], known);
    if (crossing.has('ioc')) {
      const uPnL0 = unrealizedOf(pre.mine, marks, 'USDT');
      if (!isFinite(uPnL0)) return NO_MARK_MSG;
      const r = await matchMarketOxOrder(env, symbol, uid, side, first.size, leverage, stopLoss, takeProfit, uPnL0, undefined, first.price);
      if (r.filled > 0) {
        const left = first.size - r.filled;
        firstDone = left <= sizeEps(first.size);
        first.size = Math.max(0, left);
        marks[symbol] = r.mark ?? r.avgPrice;
        iocNote = `즉시 체결 ${qtyText(r.filled)} 개` + (r.reduced > 0 ? ` — ${entryNotice(side, r.filled, r.reduced, r.opened, r.closedSide)}` : '');
      }
    }
  }
  const resting = byFillOrder.filter((l, i) => !(i === 0 && firstDone) && l.size > 0);
  if (resting.length === 0) return { notice: iocNote };

  // 즉시 체결이 났으면 잔고·포지션·대기 집계가 바뀌었다 — 다시 읽는다(한 batch, 사다리는 필요 없다). 안 났으면 미리 읽은 그대로
  // (이 요청은 아직 아무것도 쓰지 않았다 — 다른 요청이 그 사이 바꾼 잔고는 아래 잠금 가드가 실제 값으로 막는다).
  const cur = iocNote ? parseLimitReads(await env.DB.batch(limitReadStmts(env, uid, symbol, side, false))) : pre;
  const mine = cur.mine;
  const agg = cur.agg;
  if (cur.bal == null) return '로그인이 필요합니다';
  const bal = cur.bal;
  const { opp } = splitHeld(
    mine.filter((p) => p.symbol === symbol),
    side,
  );
  let cover = opp ? Math.max(0, opp.size - (agg?.reserved ?? 0)) : 0;

  type Row = Leg & { id: string; reduce: boolean; margin: number };
  const rows: Row[] = [];
  for (const l of resting) {
    const r = Math.min(l.size, cover);
    if (r > sizeEps(l.size)) {
      rows.push({ ...l, size: r, id: crypto.randomUUID(), reduce: true, margin: 0 });
      cover -= r;
    }
    const o = l.size - (r > sizeEps(l.size) ? r : 0);
    if (o > sizeEps(l.size)) rows.push({ ...l, size: o, id: crypto.randomUUID(), reduce: false, margin: (l.price * o) / leverage });
  }
  if (rows.length === 0) return iocNote ? { notice: iocNote } : '수량 오류';
  // ⚠ 즉시 체결이 이미 됐으면 그 뒤의 실패는 에러가 아니라 안내다(체결된 만큼은 반영됐다) — 나머지를 못 건 이유만 붙인다.
  const fail = (why: string) => (iocNote ? { notice: `${iocNote} · 나머지는 걸지 못했습니다: ${why}` } : why);
  // 대기 주문 개수 상한 — 한 유저가 수백 개를 걸면 매 평가가 그만큼 일을 한다(요청당 D1 쿼리 50, §6).
  const n = agg?.n ?? 0;
  if (n + rows.length > MAX_OPEN_ORDERS) {
    return fail(
      n >= MAX_OPEN_ORDERS
        ? `대기 주문은 ${MAX_OPEN_ORDERS}개까지입니다`
        : `대기 주문은 ${MAX_OPEN_ORDERS}개까지입니다 (지금 ${n}개 · 이 주문 ${rows.length}줄)`,
    );
  }

  const margin = rows.reduce((a, r) => a + r.margin, 0);
  const openQty = rows.reduce((a, r) => a + (r.reduce ? 0 : r.size), 0);
  const avgOpenPx = openQty > 0 ? (margin * leverage) / openQty : 0;
  let uPnL = 0;
  let available = 0;
  if (margin > 0) {
    // 크로스: 가용 = 여유잔고 + 그 지갑 포지션 미실현손익. 지정가도 이 가용 안에서 증거금을 잠근다.
    uPnL = unrealizedOf(mine, marks, quoteOf(symbol));
    if (!isFinite(uPnL)) return fail(NO_MARK_MSG);
    available = bal + uPnL;
    if (margin > available) return fail(noMarginMsg(available, avgOpenPx, leverage, 0));
  }

  const now = Date.now();
  // 다중행 INSERT — 문장 수가 다리 수와 무관하게(8줄/문장, 바운드 파라미터 100 한도) 거의 상수다(§6 invocation당 쿼리 50).
  const inserts: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += 8) {
    const rs = rows.slice(i, i + 8);
    inserts.push(
      env.DB.prepare(
        `INSERT INTO pending_orders (id, user_id, symbol, side, size, leverage, limit_price, margin, stop_loss, take_profit, created_at, reduce_only) VALUES ${rs.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?)').join(',')}`,
      ).bind(
        ...rs.flatMap((r) => [
          r.id,
          uid,
          symbol,
          side,
          r.size,
          r.reduce ? opp!.leverage : leverage,
          r.price,
          r.margin,
          r.reduce ? null : stopLoss,
          r.reduce ? null : takeProfit,
          now,
          r.reduce ? 1 : 0,
        ]),
      ),
    );
  }
  // ⚠⚠ 증거금 잠금(차감) + 가드 + 주문을 **한 batch** 로(2026-10-01). 예전엔 둘을 한 batch 에 넣고 가드 결과를 안 봐서
  // 0행이어도 주문이 생겼다 — 동시에 여러 번 보내면 증거금 없는 주문이 생기고, **취소하면 안 낸 증거금이 환불**됐다.
  const stmts: D1PreparedStatement[] = [];
  if (isVirtualSymbol(symbol)) stmts.push(coinOpenGuardStmt(env, symbol, now)); // 그 순간 상폐됐으면 주문 자체가 없던 일이 된다(§ _coins.ts)
  if (margin > 0) {
    stmts.push(env.DB.prepare(`UPDATE users SET ${col} = ${col} - ? WHERE id = ? AND ${col} - ? >= ?`).bind(margin, uid, margin, -uPnL), guardStmt(env));
  }
  stmts.push(...inserts);
  // 응답용 읽기는 **맨 끝**에(§ spot.ts FillIO.tail — 가드보다 뒤라 판정에 끼지 않고, 쓰기 직후의 상태를 본다)
  const tailAt = stmts.length;
  if (tail) stmts.push(...tail);
  const res = await guardedBatchResults(env, stmts);
  if (!res) return fail((isVirtualSymbol(symbol) ? await entryRefusal(env, symbol) : null) ?? noMarginMsg(available, avgOpenPx, leverage, 0));
  // (가상 코인의 크로스 몫은 위에서 이미 즉시 체결했다 — 여기 걸린 줄은 대기다. 실제 코인은 다음 평가에서 mark 크로스로 체결된다.)

  const reduced = rows.reduce((a, r) => a + (r.reduce ? r.size : 0), 0);
  const parts: string[] = iocNote ? [iocNote] : [];
  if (reduced > 0 && opp) {
    parts.push(
      `보유 ${name(opp.side)} ${qtyText(reduced)} 개는 지정가 청산(증거금 없음)으로` +
        (openQty > 0 ? `, ${qtyText(openQty)} 개는 ${name(side)} 진입으로 걸었습니다` : ' 걸었습니다'),
    );
  } else if (legs.length > 1) {
    parts.push(`분할 지정가 ${rows.length}건을 걸었습니다`);
  } else if (iocNote) {
    parts.push(`나머지 ${qtyText(openQty)} 개는 지정가로 대기합니다`);
  }
  return { notice: parts.length ? parts.join(' · ') : undefined, tail: tail ? res.slice(tailAt) : null };
}

/** 무한(반복) 조건부 옵션 파싱 — conditionalOpen/editConditional 이 공유한다.
 * 필드가 `undefined`(=아예 안 보냄)면 prev 값을 유지하고, `null`/`''` 이면 "해제"로 본다.
 * 검증 실패 시 사람이 읽을 에러 문구(string)를 반환한다. */
type RepeatOpts = { repeatMode: string; rearmPrice: number | null; cooldownMs: number; maxFills: number | null };
function parseRepeatOpts(
  body: Record<string, unknown>,
  triggerPrice: number,
  triggerDir: string,
  isOx: boolean,
  prev?: RepeatOpts,
): RepeatOpts | string {
  const base: RepeatOpts = prev ?? { repeatMode: 'continuous', rearmPrice: null, cooldownMs: 0, maxFills: null };

  let repeatMode = base.repeatMode;
  if (body.repeatMode !== undefined) {
    repeatMode = String(body.repeatMode);
    if (repeatMode !== 'continuous' && repeatMode !== 'rearm') return '반복 방식 오류';
  }

  let rearmPrice = base.rearmPrice;
  if (body.rearmPrice !== undefined) {
    rearmPrice = body.rearmPrice === null || body.rearmPrice === '' ? null : Number(body.rearmPrice);
  }
  if (rearmPrice != null) {
    if (!(rearmPrice > 0) || !isFinite(rearmPrice)) return '재무장 가격 오류';
    // 재무장은 "트리거 반대편으로 돌아오는 것"이라 트리거 가격보다 반대 방향이어야 한다.
    // below(이하로 떨어지면 진입) → 다시 오를 때 재무장이므로 재무장가 >= 트리거가.
    if (triggerDir === 'below' && rearmPrice < triggerPrice) return '재무장 가격은 트리거 가격 이상이어야 합니다';
    if (triggerDir === 'above' && rearmPrice > triggerPrice) return '재무장 가격은 트리거 가격 이하여야 합니다';
    if (isOx) rearmPrice = roundVirtual(rearmPrice);
  }

  // 클라는 사람이 읽기 쉬운 "초"로 보내고 서버는 ms 로 저장한다.
  // ⚠ `continuous` 는 **하한 5초**(MIN_CONTINUOUS_COOLDOWN_MS)를 강제한다 — 0(폴링마다 ≈1초)을 허용하면
  // 주문 하나가 월 4,650만 행을 써서 D1 포함분을 혼자 다 먹는다(§6 D1 예산, $47 청구 사건).
  // 여기서 저장값 자체를 하한으로 올려 UI 가 실제 동작과 어긋나지 않게 하고, 평가 시점에도 별도로
  // effectiveCooldownMs 로 한 번 더 막는다(하한 도입 전에 만들어진 기존 주문 방어).
  const minSec = MIN_CONTINUOUS_COOLDOWN_MS / 1000;
  let cooldownMs = base.cooldownMs;
  if (body.cooldownSec !== undefined) {
    const sec = body.cooldownSec === null || body.cooldownSec === '' ? minSec : Number(body.cooldownSec);
    if (!isFinite(sec) || sec < 0 || sec > 86400) return '재실행 간격은 0~86,400초';
    cooldownMs = Math.round(sec * 1000);
  }
  if (repeatMode === 'continuous') cooldownMs = effectiveCooldownMs(cooldownMs);

  let maxFills = base.maxFills;
  if (body.maxFills !== undefined) {
    maxFills = body.maxFills === null || body.maxFills === '' ? null : Math.round(Number(body.maxFills));
  }
  if (maxFills != null && (!(maxFills >= 1) || !isFinite(maxFills) || maxFills > 100000)) return '최대 실행 횟수는 1~100,000';

  return { repeatMode, rearmPrice, cooldownMs, maxFills };
}

async function handle(request: Request, env: Ctx['env']): Promise<Response> {
  const envErr = missingEnv(env);
  if (envErr) return bad(envErr, 500);
  const sess = await getSession(request, env);
  if (!sess) return bad('unauthorized', 401);
  const uid = sess.uid;

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return bad('invalid json');
  }

  // ⚠ 주문내역 증분 커서(§ _shared.loadState ordersSince). 액션 응답도 계정 상태를 통째로 돌려주는데,
  // 예전엔 여기에 커서를 안 실어서 **액션마다 주문 50행을 다시 읽었다** — prod 실측 하루 759회 × 50행 =
  // 3.8만 행으로, 폴링에서 없앤 낭비(2026-08-14)가 액션 경로에만 그대로 남아 있었다. 클라가 가진 마지막
  // 주문 시각을 보내면 그 이후만 읽는다(방금 체결된 주문은 당연히 그 이후라 응답에 포함된다).
  // 커서가 없으면(구버전 클라·최초) 전체를 주므로 무회귀다.
  const since = Number(body.ordersSince) || undefined;

  // 없는 코인 · 상장 전 · 상폐된 코인(§ _coins.ts)은 새 주문을 받지 않는다. 캐시로 미리 거르는 것이고(왕복 0), 진짜 판정은 각 경로가 읽은 코인
  // 행과 커밋 순간의 가드가 한다. 청산·취소 같은 다른 액션은 막을 필요가 없다 — 상폐되면 트리거 점검이 먼저 정산해 남은 게 없다.
  const opening = body.action === 'open' || body.action === 'limitOpen' || body.action === 'limitRange' || body.action === 'conditionalOpen';
  if (opening && typeof body.symbol === 'string' && isVirtualSymbol(body.symbol)) {
    const no = await entryRefusal(env, body.symbol);
    if (no) return bad(no, 403);
  }

  // ⚠ 오늘 D1 쓰기가 운영 상한(무료 한도의 95%)에 가까우면 **새 위험을 여는 주문만** 받지 않는다(§ _budget ENTRY_BLOCK_DAY_ROWS).
  // 청산·지정가 청산·취소·수정·SL/TP 는 그대로 — 포지션을 줄이는 길은 막지 않는다. 판정은 isolate 캐시(60초)라 D1 읽기는 거의 0.
  if (opening && (await autoWritesBlocked(env, 'entry'))) return bad(ENTRY_BLOCKED_MSG, 429);

  // 지정가/SL·TP/강제청산 체크는 각 액션 안에서 호출한다(수동 액션과 레이스 방지). 반환된 마크가격
  // 맵을 loadState 로 넘겨 클라가 서버와 동일 시세로 청산가/평가자산을 즉시 계산하게 한다.

  if (body.action === 'open') {
    const { symbol, side } = body;
    const size = clampOrderSize(Number(body.size));
    const leverage = Math.round(Number(body.leverage));
    if (!isSymbol(symbol)) return bad('알 수 없는 심볼');
    if (side !== 'long' && side !== 'short') return bad('방향 오류');
    if (badSize(size)) return bad('수량 오류');
    if (!(leverage >= 1 && leverage <= 250)) return bad('레버리지 1~250');

    const stopLoss = num(body.stopLoss);
    const takeProfit = num(body.takeProfit);

    // ⚠⚠ 시장가는 가상·실제 코인 모두 **호가창에 있는 물량만** 실제 호가 가격에 체결한다(잔량은 버림 = IOC, 2026-10-02).
    // 가상 코인 = 봇 호가창 walking(§ spot.ts matchMarketOxOrder), 실제 코인 = 서버가 받은 거래소 호가창 walking(아래, § _shared fetchBook).
    // 예전엔 가상은 사다리 너머를 봇이 합성 유동성으로, 실제는 시세 한 값에 수량 무제한으로 받아 줘서 1e20 개도 즉시 전량 체결됐다.
    if (isVirtualSymbol(symbol)) {
      // ⚠ 트리거 점검이 batch 한 번으로 읽은 것(포지션·이 심볼 기준가)을 그대로 쓴다(2026-11-20) — 예전엔 기준가·포지션을 따로 다시
      // 읽어 DB 를 두 번 더 오갔다(DB 는 서울, 함수는 엣지라 왕복 한 번이 50~200ms). 평가가 뭔가 바꿨을 수 있으면(fresh=null) 다시 읽는다.
      // ⚠⚠ 체결 준비 읽기(§ spot.ts marketOrderReadStmts)도 그 batch 에 같이 싣고, 응답용 계정 읽기는 체결 batch 끝에 붙인다(2026-12-09,
      // § spot.ts FillIO) — 주문 한 건이 DB 를 4번 → 2번 오간다. 미리 읽은 게 낡았을 수 있으면(평가가 뭔가 썼을 수 있음·바깥 시세를
      // 기다림) scan.extra 가 null 이라 아래에서 다시 읽는다.
      const scan = await scanTriggers(env, uid, undefined, { q: ACTION_FILL_Q }, symbol, { extra: marketOrderReadStmts(env, uid, symbol) });
      const marks = scan.prices;
      const ref = marks[symbol] ?? (await fetchPrice(env, symbol));
      // 크로스: 여유잔고 + 전 포지션 미실현손익까지 증거금으로 walking 체결에 쓸 수 있게 uPnL 을 넘긴다.
      // (가상 코인은 USDT 지갑 — 원화 포지션 손익은 섞지 않는다). 포지션은 한 번만 읽어 SL/TP 판정에도 쓴다.
      let mine: PositionRow[];
      let pre = scan.extra;
      if (scan.fresh) mine = scan.fresh.positions;
      else {
        // 다시 읽기 — 전 포지션과 체결 준비 읽기를 한 batch 로(예전엔 둘이 따로 왕복했다)
        const r = await env.DB.batch([env.DB.prepare('SELECT * FROM positions WHERE user_id = ?').bind(uid), ...marketOrderReadStmts(env, uid, symbol)]);
        mine = r[0].results as PositionRow[];
        pre = r.slice(1);
      }
      const uPnL = unrealizedOf(mine, marks, 'USDT');
      if (!isFinite(uPnL)) return bad(NO_MARK_MSG);
      // SL/TP 는 새로 여는 몫이 있을 때만 의미가 있다(원웨이 — 반대 포지션을 줄이기만 하는 주문이면 무시된다).
      const opp = mine.find((p) => p.symbol === symbol && p.side !== side);
      const opens = !opp || size > opp.size + sizeEps(opp.size);
      if (opens && !validSlTp(side, ref, stopLoss, takeProfit)) return bad(SLTP_MSG);
      const r = await matchMarketOxOrder(env, symbol, uid, side, size, leverage, stopLoss, takeProfit, uPnL, undefined, null, {
        pre,
        tail: stateReadStmts(env, uid, since),
      });
      // 사유를 구분해서 답한다 — 잔고 레이스로 못 넣은 걸 "호가 물량이 없다"로 답하면 원인을 오해한다.
      if (!(r.filled > 0)) {
        if (r.reason === 'closed') return bad((await entryRefusal(env, symbol)) ?? DELISTED_MSG, 403);
        return r.reason === 'changed'
          ? bad(CHANGED_MSG, 409)
          : bad(r.reason === 'margin' ? RACE_MSG : '체결 가능한 호가 물량이 없습니다');
      }
      marks[symbol] = r.mark ?? ref;
      // 응답은 체결 batch 끝에서 읽은 계정 상태로(§ FillIO.tail) — loadState 는 더 읽지 않는다.
      const after = r.tail ? parseStateRows(r.tail) : null;
      return json({
        ...(await loadState(env, uid, marks, since, after?.snapshot, after?.head)),
        notice: entryNotice(side, size, r.reduced, r.opened, r.closedSide, r.short),
      });
    }

    // 실제 코인: 트리거 평가·mark·호가창을 병렬로 받아 롱/숏 버튼 지연을 줄인다. 셋 다 끝난 뒤에야 잔고/기존포지션을
    // 읽으므로(아래) 원자성 문제는 없다. ⚠ 호가창을 못 받으면 체결하지 않는다 — 물량을 모르는데 무한으로 치지 않는다.
    // mark(price)는 SL/TP 검증·증거금 안내·화면 시세용이고, 체결가·체결 수량은 호가창에서 나온다.
    const [marks, price, book] = await Promise.all([checkTriggers(env, uid), fetchPrice(env, symbol), fetchBook(symbol).catch(() => null)]);
    if (!book) return bad(NO_BOOK_MSG);

    // ⚠ 원화 심볼은 원화 지갑에서 증거금·수수료가 나간다(§ _shared quoteOf) — 컬럼을 하드코딩하지 말 것.
    // 잔고와 요율(누적 거래대금)은 같은 users 행 — 한 번에. 이 심볼의 포지션은 양방향을 한 번에(원웨이 넷팅 + 레버리지 고정).
    const col = balColOf(symbol);
    const [user, held] = await Promise.all([
      env.DB.prepare(`SELECT ${col} AS bal, total_volume FROM users WHERE id = ?`).bind(uid).first<{ bal: number; total_volume: number }>(),
      heldPositions(env, uid, symbol),
    ]);
    if (!user) return bad('unauthorized', 401);

    // 크로스 마진 가용 증거금 = 여유잔고 + 전 포지션 미실현손익. 이익 중이면 그 미실현이익까지 새
    // 주문 증거금으로 쓸 수 있고(그때 balance 는 -uPnL 까지 음수 허용), 손실 중이면 가용이 줄어든다.
    // 잔고 차감 가드는 balance - margin >= -uPnL (⟺ available >= margin) 로 원자적으로 막는다.
    const uPnL = await unrealizedTotal(env, uid, marks, quoteOf(symbol));
    if (!isFinite(uPnL)) return bad(NO_MARK_MSG); // 시세 모르는 포지션의 손실을 0 으로 치고 새 위험을 받지 않는다
    // 수수료 = 명목금액(체결가×수량) × VIP 등급 수수료율. 진입 시엔 증거금과 **함께** 차감해야
    // 원자 가드가 성립한다(따로 빼면 증거금은 통과하고 수수료만 실패하는 틈이 생긴다).
    const feeRate = vipOf(user.total_volume ?? 0).rate;

    // ⚠⚠ 원웨이(§ _shared planRealEntry): 반대 포지션이 있으면 그걸 먼저 줄이고(증거금 불필요), 다 닫은 뒤 남는 수량만 연다.
    // 같은 방향이면 그 포지션에 합친다(평단 재계산, 레버리지는 최초 진입 값 고정 — 합치기는 SQL 상대값, § positionAddStmts).
    // 호가창 walking: ① 물량만큼으로 자르고 ② 순수 진입이면 그 수량도 mark 로 따져 감당 못 하면 거부("최대 약 N 개") ③ 실제 호가
    // 가격(슬리피지 포함)으로 다시 먹되 가용 안에서만. 잔고 차감(크로스 가드)·선점·포지션·원장은 **한 batch** 다(2026-10-01, 가드 문장).
    const plan = planRealEntry(env, {
      uid,
      symbol,
      side,
      size,
      leverage,
      stopLoss,
      takeProfit,
      levels: takeSideOf(book, side === 'long'),
      mark: price,
      bal: user.bal ?? 0,
      uPnL,
      feeRate,
      held,
      strict: true,
      now: Date.now(),
    });
    const effLev = plan.noMargin?.effLev ?? leverage;
    if (plan.noMargin) return bad(noMarginMsg(plan.noMargin.available, price, effLev, feeRate));
    if (!(plan.reduced + plan.opened > 0)) return bad('체결 가능한 호가 물량이 없습니다');
    // ⚠ SL/TP 는 **지금 가격** 기준(롱: 손절 < 현재가 < 익절) — 새로 여는 몫이 있을 때만 의미가 있다(줄이기만이면 무시).
    if (plan.opened > 0 && !validSlTp(side, price, stopLoss, takeProfit)) return bad(SLTP_MSG);
    if (!(await guardedBatch(env, plan.stmts))) {
      return plan.reduced > 0 ? bad(CHANGED_MSG, 409) : bad(RACE_MSG);
    }

    // 화면 시세는 mark 그대로(체결가는 슬리피지만큼 불리하다 — 그 차이가 곧 진입 직후의 미실현손익이다).
    marks[symbol] = price;
    return json({
      ...(await loadState(env, uid, marks, since)),
      notice: entryNotice(side, size, plan.reduced, plan.opened, plan.closedSide, plan.why),
    });
  }

  if (body.action === 'close') {
    const positionId = typeof body.positionId === 'string' ? body.positionId : '';
    // 트리거 점검이 읽은 포지션을 그대로 쓴다(평가가 뭔가 바꿨을 수 있으면 다시 읽는다 — § scanTriggers fresh).
    // ⚠ 가상 코인 청산 준비 읽기(요율·사다리·봇 거래대금 — 사다리는 포지션 id 로 페어를 고른다)도 그 batch 에 같이 싣는다(2026-12-09,
    // § spot.ts FillIO — 실제 코인 포지션이면 사다리 행이 없어 빈 결과고 쓰지 않는다).
    const scan = await scanTriggers(env, uid, undefined, { q: ACTION_FILL_Q }, undefined, { extra: closeReadStmts(env, uid, { positionId }) });
    const marks = scan.prices;
    let pre = scan.extra;
    let pos: PositionRow | null;
    if (scan.fresh) pos = scan.fresh.positions.find((p) => p.id === positionId) ?? null;
    else {
      // 다시 읽기 — 포지션과 청산 준비 읽기를 한 batch 로(예전엔 둘이 따로 왕복했다)
      const r = await env.DB.batch([
        env.DB.prepare('SELECT * FROM positions WHERE id = ? AND user_id = ?').bind(positionId, uid),
        ...closeReadStmts(env, uid, { positionId }),
      ]);
      pos = (r[0].results[0] as PositionRow | undefined) ?? null;
      pre = r.slice(1);
    }
    if (!pos) return bad('포지션을 찾을 수 없음', 404);

    // 부분 청산: size 를 지정하면 그만큼만, 생략하면 전량.
    const reqSize = num(body.size);
    if (reqSize != null && !(reqSize > 0)) return bad('청산 수량 오류');
    // 오차는 크기 비례(sizeEps) — 수량이 1e15 개쯤 되면 화면 표기·재계산 왕복에서 생기는 오차 자체가
    // 1e-9 보다 커서, 고정 오차로 비교하면 "전량 청산"이 보유량 초과로 거부된다.
    if (reqSize != null && reqSize > pos.size + sizeEps(pos.size)) return bad('보유 수량보다 많습니다');
    const closeSize = reqSize == null ? pos.size : reqSize;

    // OX/USDT 시장가 청산 = 봇 호가창을 walking 하며 "있는 물량만" 실제 호가 가격에 청산(매물 없으면 부분).
    // ⚠ 예전엔 호가창 무관하게 ref 한 값에 전량 청산돼 "매물 없어도 전량 청산"되던 버그 → 진입과 대칭으로 교체.
    if (isVirtualSymbol(pos.symbol)) {
      const { filled, mark, changed, tail } = await marketCloseOxPosition(env, uid, pos, closeSize, { pre, tail: stateReadStmts(env, uid, since) });
      if (changed) return bad(CHANGED_MSG, 409); // 그 사이 다른 청산·체결이 이 포지션을 바꿨다(연타·두 탭·트리거)
      if (!(filled > 0)) return bad('청산할 수 있는 호가 물량이 없습니다');
      if (mark != null) marks[pos.symbol] = mark;
      // 응답은 체결 batch 끝에서 읽은 계정 상태로(§ spot.ts FillIO.tail) — loadState 는 더 읽지 않는다.
      const after = tail ? parseStateRows(tail) : null;
      return json({
        ...(await loadState(env, uid, marks, since, after?.snapshot, after?.head)),
        notice: closeShortNotice(closeSize, filled, pos.size - filled),
      });
    }

    // 실제 코인: 서버가 받은 거래소 호가창을 먹으며 청산한다(롱 청산 = 매수호가에 판다). 있는 물량만 — 모자라면 그만큼만
    // 부분 청산하고 나머지는 포지션에 남는다(§ _shared fetchBook). 예전엔 시세 한 값에 수량 무제한으로 전량 청산했다.
    const book = await fetchBook(pos.symbol).catch(() => null);
    if (!book) return bad(NO_BOOK_MSG);
    const w = walkBook(takeSideOf(book, pos.side === 'short'), closeSize);
    if (!(w.filled > 0)) return bad('청산할 수 있는 호가 물량이 없습니다');
    const price = w.cost / w.filled; // 가중평균 청산가
    const isPartial = w.filled < pos.size - sizeEps(pos.size);
    const dir = pos.side === 'long' ? 1 : -1;
    const cut = { size: isPartial ? w.filled : pos.size, margin: isPartial ? (pos.margin * w.filled) / pos.size : pos.margin, full: !isPartial };
    const pnl = (price - pos.entry_price) * cut.size * dir;
    const now = Date.now();
    // 청산 수수료는 환급액에서 뺀다(증거금 + 손익 − 수수료).
    const closeRate = await feeRateOf(env, uid);
    const closeNotional = price * cut.size;
    const closeFee = closeNotional * closeRate;

    const col = balColOf(pos.symbol);
    // ⚠⚠ 포지션 선점(읽은 수량·증거금 그대로일 때만 줄이거나 지운다) + 가드 + 환급을 한 batch 로(2026-10-01).
    // 예전엔 환급과 삭제를 한 batch 에 넣고 삭제가 실제로 지웠는지 보지 않아서, 같은 포지션을 동시에 N번 청산하면
    // N번 환급됐다(감사). 위 fetchBook 이 외부 요청이라 그 사이 창이 길다.
    const ok = await claimThenSettle(
      env,
      [positionClaimStmt(env, uid, pos, cut)],
      [
        env.DB.prepare(`UPDATE users SET ${col} = ${col} + ? WHERE id = ?`).bind(cut.margin + pnl - closeFee, uid),
        ...feeAccrualStmts(env, uid, pos.symbol, 'close', closeNotional, closeRate, closeFee, now),
        env.DB.prepare(
          'INSERT INTO orders (id, user_id, symbol, side, price, size, leverage, kind, pnl, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        ).bind(crypto.randomUUID(), uid, pos.symbol, pos.side, price, cut.size, pos.leverage, 'close', pnl, now),
      ],
    );
    if (!ok) return bad(CHANGED_MSG, 409);

    // 화면 시세(marks)는 트리거 평가가 받은 mark 그대로 — 청산가는 호가를 먹은 평균이라 현재가가 아니다.
    return json({ ...(await loadState(env, uid, marks, since)), notice: closeShortNotice(closeSize, cut.size, pos.size - cut.size) });
  }

  // 지정가 청산(reduce-only) — 포지션을 지정가에 청산 예약. 증거금을 새로 잠그지 않고(청산이므로),
  // pending_orders 에 reduce_only=1 로 쌓아둔다. 체결 시(OX=호가창 walking, 실제코인=mark 가 지정가 크로스)
  // 새 포지션을 열지 않고 대상 포지션을 그 수량만큼 줄인다(checkTriggers). 주문 방향(side)은 포지션 반대.
  if (body.action === 'limitClose') {
    const marks = await checkTriggers(env, uid);
    const positionId = typeof body.positionId === 'string' ? body.positionId : '';
    // ⚠ 검증·배치에 필요한 읽기(포지션 · 이 유저의 대기 주문 — 청산 예약 합과 개수 · 가상 코인 청산 준비 읽기 — 요율·사다리·봇 거래대금)를
    // **batch 한 번**에(2026-12-09). 예전엔 하나씩 차례로 읽어 DB 를 세 번 오갔고(§6 — 지연은 곧 왕복 수), 즉시 매칭이 또 셋을 다시 읽었다.
    // (실제 코인 포지션이면 사다리 행이 없어 청산 준비 읽기는 쓰지 않는다.)
    const r0 = await env.DB.batch([
      env.DB.prepare('SELECT * FROM positions WHERE id = ? AND user_id = ?').bind(positionId, uid),
      env.DB.prepare('SELECT symbol, side, size, reduce_only FROM pending_orders WHERE user_id = ?').bind(uid),
      ...closeReadStmts(env, uid, { positionId }),
    ]);
    const [posRes, pendRes] = r0;
    const closePre = r0.slice(2); // § spot.ts closeReadStmts — [요율, 사다리 행, 봇 거래대금]
    const pos = (posRes.results[0] as PositionRow | undefined) ?? null;
    if (!pos) return bad('포지션을 찾을 수 없음', 404);
    const pend = pendRes.results as { symbol: string; side: string; size: number; reduce_only: number }[];

    const size = Number(body.size);
    let limitPrice = Number(body.limitPrice);
    if (!(size > 0) || !isFinite(size)) return bad('청산 수량 오류');
    if (!(limitPrice > 0) || !isFinite(limitPrice)) return bad('지정가 오류');
    if (isVirtualSymbol(pos.symbol)) limitPrice = roundVirtual(limitPrice); // 가상 코인 유효숫자 4자리 틱

    const closeSide = pos.side === 'long' ? 'short' : 'long'; // 롱 청산=매도(short), 숏 청산=매수(long)
    // ⚠ 청산 가능 수량 = 보유수량 − 이미 걸어둔 지정가 청산(reduce-only) 합. 예전엔 `size > pos.size` 로만
    // 검증해서, 100 짜리 포지션에 청산 예약 100 을 여러 번 쌓아 보유량을 초과하는 청산 주문이 가능했다
    // (원웨이 모드라 symbol+closeSide 의 reduce_only 는 전부 이 포지션이 대상). 예약분을 빼고 검증한다.
    const reserved = pend.reduce((a, p) => a + (p.symbol === pos.symbol && p.side === closeSide && p.reduce_only === 1 ? p.size : 0), 0);
    const closable = pos.size - reserved;
    if (size > closable + sizeEps(pos.size)) return bad('청산 가능 수량을 초과합니다 (이미 예약된 지정가 청산 포함)');
    if (pend.length >= MAX_OPEN_ORDERS) return bad(`대기 주문은 ${MAX_OPEN_ORDERS}개까지입니다`);

    const now = Date.now();
    const pendingId = crypto.randomUUID();
    // reduce_only=1, margin=0(증거금 안 잠금), SL/TP 없음(청산 주문엔 불필요).
    const insert = env.DB.prepare(
      'INSERT INTO pending_orders (id, user_id, symbol, side, size, leverage, limit_price, margin, stop_loss, take_profit, created_at, reduce_only) VALUES (?,?,?,?,?,?,?,?,?,?,?,1)',
    ).bind(pendingId, uid, pos.symbol, closeSide, size, pos.leverage, limitPrice, 0, null, null, now);

    // OX 는 제출 즉시 봇 호가창에 매칭 시도(marketable 이면 바로 체결, 아니면 대기). 실제 코인은 checkTriggers 가
    // mark 가 지정가를 크로스할 때 체결한다.
    // ⚠ 매칭은 **지금 사다리와 크로스할 때만** 부른다(2026-12-09) — 매칭 함수는 주문·포지션·사다리를 각자 다시 읽어서, 안 걸리는 주문(대부분)에
    // 부르면 DB 를 세 번 더 오가고 체결은 0 이었다(같은 사다리면 결과가 같다 — 크로스 판정은 매칭이 먹을 호가와 같은 makerLevels).
    if (isVirtualSymbol(pos.symbol)) {
      const bookJson = (closePre[1].results[0] as { book_json: string | null } | undefined)?.book_json ?? null;
      const row: PendingRow = {
        id: pendingId,
        user_id: uid,
        symbol: pos.symbol,
        side: closeSide,
        size,
        leverage: pos.leverage,
        limit_price: limitPrice,
        margin: 0,
        stop_loss: null,
        take_profit: null,
        created_at: now,
        reduce_only: 1,
        last_fill_at: null,
      };
      if ((await crossingOxPendings(env, [row], { [pos.symbol]: parseBook(bookJson) })).has(pendingId)) {
        await insert.run();
        // 방금 넣은 주문(= row)과 위에서 읽은 포지션·청산 준비 읽기로 바로 매칭하고, 응답용 읽기는 체결 batch 끝에(§ spot.ts FillIO).
        // 그 사이 포지션이 바뀌었으면 체결 batch 의 선점이 막고 주문은 대기로 남는다(예전과 같다).
        const m = await matchReduceOnlyOxKnown(env, row, pos, { pre: closePre, tail: stateReadStmts(env, uid, since) });
        const after = m.tail ? parseStateRows(m.tail) : null;
        return json(await loadState(env, uid, marks, since, after?.snapshot, after?.head));
      }
    }
    // 대기로 걸리는 경우 — INSERT 와 응답용 읽기를 한 batch 로(§ spot.ts FillIO.tail)
    const res = await env.DB.batch([insert, ...stateReadStmts(env, uid, since)]);
    const after = parseStateRows(res.slice(1));
    return json(await loadState(env, uid, marks, since, after.snapshot, after.head));
  }

  // 지정가 진입 — 한 가격(limitOpen) 또는 **분할 지정가**(limitRange: 시작가~끝가를 count 등분, 총 수량을 균등 분배).
  // 둘 다 "다리(leg) 목록"으로 바꿔 같은 배치 코드(placeLimitLegs)를 탄다.
  if (body.action === 'limitOpen' || body.action === 'limitRange') {
    const { symbol, side } = body;
    const leverage = Math.round(Number(body.leverage));
    if (!isSymbol(symbol)) return bad('알 수 없는 심볼');
    // (체결 몫: 가상 코인은 0 — 아래 placeLimitLegs 주석)
    // ⚠ 배치에 필요한 읽기(대기 집계·잔고·포지션·사다리 — § limitReadStmts)를 트리거 점검과 같은 batch 로 싣는다(2026-12-09). 점검이 뭔가
    // 썼을 수 있거나 바깥 시세를 기다렸으면 scan.extra 가 null 이라 아래에서 다시 읽는다.
    const scan = await scanTriggers(env, uid, undefined, { q: isVirtualSymbol(symbol) ? 0 : ACTION_FILL_Q }, symbol, {
      extra: limitReadStmts(env, uid, symbol, typeof side === 'string' ? side : ''),
    });
    const marks = scan.prices;
    // 위 점검이 이 코인의 행을 방금 읽었으므로(want) 이 판정은 캐시가 아니라 지금 값이다 — 왕복은 늘지 않는다.
    const no = isVirtualSymbol(symbol) ? await entryRefusal(env, symbol) : null;
    if (no) return bad(no, 403);
    if (side !== 'long' && side !== 'short') return bad('방향 오류');
    if (!(leverage >= 1 && leverage <= 250)) return bad('레버리지 1~250');
    const isOx = isVirtualSymbol(symbol);
    const size = clampOrderSize(Number(body.size)); // limitRange 면 총 수량
    if (badSize(size)) return bad('수량 오류');

    const stopLoss = num(body.stopLoss);
    const takeProfit = num(body.takeProfit);
    // 모든 다리에 같은 SL/TP 가 걸린다 — 다리마다 그 지정가 기준으로 맞아야 한다(롱: 손절 < 모든 지정가 < 익절).
    const slTpOk = (legs: Leg[]) => legs.every((l) => validSlTp(side, l.price, stopLoss, takeProfit));

    let legsOf: Leg[] | ((slots: number) => Leg[] | string);
    if (body.action === 'limitOpen') {
      let limitPrice = Number(body.limitPrice);
      if (!(limitPrice > 0) || !isFinite(limitPrice)) return bad('지정가 오류');
      // OX 는 4자리 틱(0.0001) 정합성 유지 — 유저가 더 세밀한 지정가를 넣어도 호가창/체결이 4자리를 넘지 않게.
      if (isOx) limitPrice = roundVirtual(limitPrice);
      legsOf = [{ price: limitPrice, size }];
      if (!slTpOk(legsOf)) return bad(SLTP_MSG);
    } else {
      // 분할 지정가 — 유저는 시작가·끝가·총 수량만 준다. 분할 수는 남은 대기 주문 자리에 맞춰 여기서 정한다(§ autoRangeCount).
      const start = Number(body.startPrice);
      const end = Number(body.endPrice);
      if (!(start > 0) || !isFinite(start)) return bad('시작가 오류');
      if (!(end > 0) || !isFinite(end)) return bad('끝가 오류');
      // 실제 코인의 호가 단위(소수 자릿수)는 클라가 안다(바이낸스 tickSize) — 다리 가격을 거기 맞출 뿐이라 돈과 무관한 값이다.
      const dpRaw = Math.round(Number(body.tickDp));
      const tickDp = !isOx && dpRaw >= 0 && dpRaw <= 12 ? dpRaw : null;
      const tick = isOx ? virtualTick(Math.min(start, end)) : tickDp != null ? 10 ** -tickDp : 0;
      if (!slTpOk([{ price: start, size }, { price: end, size }])) return bad(SLTP_MSG); // 다리는 전부 이 둘 사이
      legsOf = (slots) => rangeLegs(start, end, autoRangeCount(start, end, tick, slots), size, isOx, tickDp);
    }

    // ⚠ 가상 코인은 이 요청에서 즉시 체결(쿼리 ~25)까지 할 수 있어, 앞의 트리거 평가는 강제청산만(체결 몫 0 — 걸린 지정가·SL/TP 는 다음
    // 폴링 ≈1초에서). 안 그러면 트리거 체결 하나 + 즉시 체결 + 대기 주문 기록이 요청당 쿼리 50 을 넘을 수 있다(§6).
    const pre = parseLimitReads(scan.extra ?? (await env.DB.batch(limitReadStmts(env, uid, symbol, side))));
    const placed = await placeLimitLegs(env, uid, marks, symbol, side, leverage, legsOf, stopLoss, takeProfit, pre, stateReadStmts(env, uid, since));
    if (typeof placed === 'string') return bad(placed);
    // 응답은 주문 batch 끝에서 읽은 계정 상태로(즉시 체결로 다 끝나 batch 가 없었으면 loadState 가 읽는다)
    const after = placed.tail ? parseStateRows(placed.tail) : null;
    return json({ ...(await loadState(env, uid, marks, since, after?.snapshot, after?.head)), notice: placed.notice });
  }

  if (body.action === 'cancelLimit') {
    const marks = await checkTriggers(env, uid);
    const pendingId = typeof body.pendingId === 'string' ? body.pendingId : '';
    const pending = await env.DB.prepare('SELECT * FROM pending_orders WHERE id = ? AND user_id = ?')
      .bind(pendingId, uid)
      .first<PendingRow>();
    if (!pending) return bad('주문을 찾을 수 없음', 404);

    const col = balColOf(pending.symbol);
    // ⚠⚠ 환불액은 **지워지는 그 순간의 행**에서 읽는다(한 batch = 한 트랜잭션, 2026-10-01). 예전엔 미리 읽어 둔 margin 을
    // 무조건 더하고 삭제 결과를 안 봐서, 동시에 두 번 취소하면 두 번 환불됐고 부분 체결과 겹치면 이미 포지션으로 옮겨간
    // 증거금까지 돌려줬다. 행이 이미 없으면 0 을 더하고(무해) 삭제도 0행이다.
    // 응답용 계정 읽기도 같은 batch 끝에(§ spot.ts FillIO.tail — DB 왕복 하나가 준다)
    const res = await env.DB.batch([
      env.DB.prepare(
        `UPDATE users SET ${col} = ${col} + COALESCE((SELECT margin FROM pending_orders WHERE id = ? AND user_id = ?), 0) WHERE id = ?`,
      ).bind(pendingId, uid, uid),
      env.DB.prepare('DELETE FROM pending_orders WHERE id = ? AND user_id = ?').bind(pendingId, uid),
      ...stateReadStmts(env, uid, since),
    ]);
    if (res[1].meta.changes !== 1) return bad('주문이 방금 체결되거나 취소됐습니다', 409);

    const after = parseStateRows(res.slice(2));
    return json(await loadState(env, uid, marks, since, after.snapshot, after.head));
  }

  // 미체결 전부 취소(2026-11-02) — 진입 지정가에 잠긴 증거금은 각자 지갑(USDT·원화)으로 돌려주고, 지정가 청산(margin 0)은 그냥 지운다.
  // ⚠ 환불액은 cancelLimit 과 같은 원칙으로 **지워지는 그 순간의 행**에서 읽는다(한 batch = 한 트랜잭션) — 그 사이 체결된 몫은 이미
  // 행에서 빠져 있으므로 두 번 돌려주지 않는다. 문장 수는 주문 수와 무관하게 2개(§6).
  if (body.action === 'cancelAllLimits') {
    const marks = await checkTriggers(env, uid);
    const krw = KRW_SYMBOLS.map(() => '?').join(',');
    const res = await env.DB.batch([
      env.DB.prepare(
        `UPDATE users SET
           balance = balance + (SELECT COALESCE(SUM(margin), 0) FROM pending_orders WHERE user_id = ? AND symbol NOT IN (${krw})),
           krw_balance = krw_balance + (SELECT COALESCE(SUM(margin), 0) FROM pending_orders WHERE user_id = ? AND symbol IN (${krw}))
         WHERE id = ?`,
      ).bind(uid, ...KRW_SYMBOLS, uid, ...KRW_SYMBOLS, uid),
      env.DB.prepare('DELETE FROM pending_orders WHERE user_id = ?').bind(uid),
      ...stateReadStmts(env, uid, since), // 응답용 계정 읽기도 같은 batch 끝에(§ spot.ts FillIO.tail)
    ]);
    const n = res[1].meta.changes ?? 0;
    const after = parseStateRows(res.slice(2));
    return json({
      ...(await loadState(env, uid, marks, since, after.snapshot, after.head)),
      notice: n > 0 ? `미체결 ${n}건을 모두 취소했습니다` : '취소할 미체결 주문이 없습니다',
    });
  }

  // 미체결(지정가) 주문의 지정가·수량 수정. 진입 지정가는 증거금을 재계산해 델타만큼 잔고를 원자 조정
  // (추가 잠금은 크로스 가용 가드), reduce-only(지정가 청산)는 증거금이 없어 값만 갱신. 값 변경 후 OX 는
  // 새 가격으로 즉시 재매칭(marketable 이면 바로 체결). 취소 후 재주문 대신 한 번에 수정.
  if (body.action === 'editLimit') {
    const marks = await checkTriggers(env, uid);
    const pendingId = typeof body.pendingId === 'string' ? body.pendingId : '';
    const pending = await env.DB.prepare('SELECT * FROM pending_orders WHERE id = ? AND user_id = ?')
      .bind(pendingId, uid)
      .first<PendingRow>();
    if (!pending) return bad('주문을 찾을 수 없음', 404);

    let newLimit = body.limitPrice != null ? Number(body.limitPrice) : pending.limit_price;
    const newSize = clampOrderSize(body.size != null ? Number(body.size) : pending.size);
    if (!(newLimit > 0) || !isFinite(newLimit)) return bad('지정가 오류');
    if (badSize(newSize)) return bad('수량 오류');
    if (isVirtualSymbol(pending.symbol)) newLimit = roundVirtual(newLimit); // 가상 코인 유효숫자 4자리 틱

    if (pending.reduce_only) {
      // 지정가 청산 — 증거금 없음(margin=0), 값만 갱신. ⚠ 단, 대상 포지션의 청산 가능 수량을 초과하지
      // 않게 검증한다(이 주문 제외한 다른 예약분 + 이 주문의 newSize ≤ 보유수량). 포지션이 이미 없으면
      // 고아 주문이라 검증 스킵(다음 트리거에서 자동 정리됨).
      const posSide = pending.side === 'short' ? 'long' : 'short'; // 청산 대상 포지션 방향(주문 side 의 반대)
      const tgt = await env.DB.prepare('SELECT size FROM positions WHERE user_id = ? AND symbol = ? AND side = ?')
        .bind(uid, pending.symbol, posSide)
        .first<{ size: number }>();
      if (tgt) {
        const othersRow = await env.DB.prepare(
          'SELECT COALESCE(SUM(size), 0) AS reserved FROM pending_orders WHERE user_id = ? AND symbol = ? AND side = ? AND reduce_only = 1 AND id != ?',
        )
          .bind(uid, pending.symbol, pending.side, pendingId)
          .first<{ reserved: number }>();
        const closable = tgt.size - (othersRow?.reserved ?? 0);
        if (newSize > closable + sizeEps(tgt.size)) return bad('청산 가능 수량을 초과합니다 (이미 예약된 지정가 청산 포함)');
      }
      // ⚠ 읽은 값이 그대로일 때만 바꾼다(compare-and-swap) — 그 사이 일부 체결됐으면 체결된 수량을 되살리지 않게.
      const upd = await env.DB.prepare(
        'UPDATE pending_orders SET limit_price = ?, size = ? WHERE id = ? AND user_id = ? AND size = ? AND limit_price = ?',
      )
        .bind(newLimit, newSize, pendingId, uid, pending.size, pending.limit_price)
        .run();
      if (upd.meta.changes !== 1) return bad(CHANGED_MSG, 409);
      if (isVirtualSymbol(pending.symbol)) await matchReduceOnlyOxPending(env, pendingId);
      return json(await loadState(env, uid, marks, since));
    }

    // 진입 지정가 — 증거금 재계산. delta(=신규-기존)만큼 잔고를 조정한다. 추가 잠금(delta>0)은 크로스
    // 가용(여유잔고+미실현손익)이 충분해야 한다. ⚠ 잔고 차감을 "먼저" 원자 가드로 확정하고, 성공했을
    // 때만 pending 을 수정한다 — batch 로 묶으면 잔고 가드가 0행 매칭(증거금 부족)이어도 pending UPDATE 는
    // 그대로 커밋돼 "증거금 없이 주문만 커지는" 상태가 된다(D1 batch 는 조건부 UPDATE 0행을 실패로 보지 않음).
    // ⚠⚠ 그리고 주문 수정 자체도 **읽은 값이 그대로일 때만**(compare-and-swap, 2026-10-01). 예전엔 무조건 덮어써서
    // (a)같은 수정을 동시에 두 번 보내면 델타 환불이 두 번 됐고 (b)부분 체결된 주문이 원래 수량으로 되살아나 같은 증거금으로
    // 두 번 체결됐다(감사). 바뀌었으면 차감한 델타를 되돌리고 409 — 유저가 최신 주문을 보고 다시 고치면 된다.
    // 주문 수정(CAS) + 가드 → 잔고 조정(추가 잠금이면 크로스 가드 + 가드, 환불이면 그냥 더하기)을 **한 batch** 로 — 둘 중
    // 하나라도 걸리면 통째로 되돌려진다(§ _shared 가드 문장). 어느 쪽이었는지는 실패했을 때만 주문을 다시 읽어 가린다.
    const newMargin = (newLimit * newSize) / pending.leverage;
    const delta = newMargin - pending.margin; // >0: 추가 잠금 / <0: 환불
    const col = balColOf(pending.symbol);
    let uPnL = 0;
    if (delta > 0) {
      uPnL = await unrealizedTotal(env, uid, marks, quoteOf(pending.symbol));
      if (!isFinite(uPnL)) return bad(NO_MARK_MSG);
    }
    const stmts = [
      env.DB.prepare(
        'UPDATE pending_orders SET limit_price = ?, size = ?, margin = ? WHERE id = ? AND user_id = ? AND size = ? AND margin = ? AND limit_price = ?',
      ).bind(newLimit, newSize, newMargin, pendingId, uid, pending.size, pending.margin, pending.limit_price),
      guardStmt(env),
    ];
    if (delta > 0) {
      stmts.push(
        env.DB.prepare(`UPDATE users SET ${col} = ${col} - ? WHERE id = ? AND ${col} - ? >= ?`).bind(delta, uid, delta, -uPnL),
        guardStmt(env),
      );
    } else if (delta < 0) {
      stmts.push(env.DB.prepare(`UPDATE users SET ${col} = ${col} + ? WHERE id = ?`).bind(-delta, uid));
    }
    if (!(await guardedBatch(env, stmts))) {
      const cur = await env.DB.prepare('SELECT size, margin, limit_price FROM pending_orders WHERE id = ? AND user_id = ?')
        .bind(pendingId, uid)
        .first<{ size: number; margin: number; limit_price: number }>();
      const same = cur && cur.size === pending.size && cur.margin === pending.margin && cur.limit_price === pending.limit_price;
      return same ? bad('증거금이 부족합니다') : bad(CHANGED_MSG, 409);
    }
    if (isVirtualSymbol(pending.symbol)) await matchLimitPendingAgainstBook(env, pendingId);

    return json(await loadState(env, uid, marks, since));
  }

  // 조건부(스탑) 주문 생성 — 증거금을 미리 잠그지 않고(스탑 관행), 트리거 가격을 넘어서면 시장가로
  // 진입한다(체결은 checkTriggers 의 settleConditionalOrder). 생성 직후 checkTriggers 를 한 번 돌려
  // "이미 트리거 조건을 만족하는" 스탑은 그 자리에서 바로 체결시킨다(거래소 동일).
  if (body.action === 'conditionalOpen') {
    const { symbol, side } = body;
    const size = clampOrderSize(Number(body.size));
    const leverage = Math.round(Number(body.leverage));
    let triggerPrice = Number(body.triggerPrice);
    const triggerDir = body.triggerDir;
    if (!isSymbol(symbol)) return bad('알 수 없는 심볼');
    if (side !== 'long' && side !== 'short') return bad('방향 오류');
    if (badSize(size)) return bad('수량 오류');
    if (!(leverage >= 1 && leverage <= 250)) return bad('레버리지 1~250');
    if (!(triggerPrice > 0) || !isFinite(triggerPrice)) return bad('트리거 가격 오류');
    if (triggerDir !== 'above' && triggerDir !== 'below') return bad('트리거 방향 오류');
    if (isVirtualSymbol(symbol)) triggerPrice = roundVirtual(triggerPrice); // 가상 코인 유효숫자 4자리 틱

    // ── 무한(반복) 조건부 ── 체결돼도 주문이 남는다. size 는 "1회 실행 수량"이 된다(차감하지 않음).
    const repeating = body.repeating === true || body.repeating === 1;
    const rep = parseRepeatOpts(body, triggerPrice, triggerDir, isVirtualSymbol(symbol));
    if (typeof rep === 'string') return bad(rep);
    // 증거금을 안 잠그는 주문이라 개수 상한이 유일한 브레이크다(§ MAX_OPEN_ORDERS).
    const condCount = await env.DB.prepare('SELECT COUNT(*) AS n FROM conditional_orders WHERE user_id = ?').bind(uid).first<{ n: number }>();
    if ((condCount?.n ?? 0) >= MAX_OPEN_ORDERS) return bad(`조건부 주문은 ${MAX_OPEN_ORDERS}개까지입니다`);

    const now = Date.now();
    const insert = env.DB.prepare(
      'INSERT INTO conditional_orders (id, user_id, symbol, side, size, leverage, trigger_price, trigger_dir, created_at, repeating, armed, rearm_price, fill_count, max_fills, repeat_mode, cooldown_ms, last_fill_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).bind(
      crypto.randomUUID(),
      uid,
      symbol,
      side,
      size,
      leverage,
      triggerPrice,
      triggerDir,
      now,
      repeating ? 1 : 0,
      1, // armed — 이미 조건을 만족하는 상태로 만들면 아래 checkTriggers 에서 곧바로 1회 실행된다
      rep.rearmPrice,
      0,
      rep.maxFills,
      rep.repeatMode,
      rep.cooldownMs,
      null,
    );
    // 가상 코인은 그 순간 열려 있을 때만 들어간다(§ _coins.ts — 상폐와 겹치면 주문 자체가 없던 일이 된다)
    if (!(await guardedBatch(env, isVirtualSymbol(symbol) ? [insert, coinOpenGuardStmt(env, symbol, now)] : [insert]))) return bad(DELISTED_MSG, 403);

    // 방금 넣은 조건부까지 포함해 평가(이미 트리거된 스탑이면 즉시 체결). marks 를 loadState 로 전달.
    // 이 액션은 따로 무거운 일을 안 하므로 폴링과 같은 체결 몫을 준다(가상 코인 스탑도 그 자리에서 체결되게).
    const marks = await checkTriggers(env, uid, undefined, { q: POLL_FILL_Q });
    return json(await loadState(env, uid, marks, since));
  }

  // 조건부 주문 수정 — 트리거가/수량/조건(이상·이하)/레버리지 + 반복 설정을 취소 없이 바꾼다.
  // 증거금을 잠그지 않는 주문이라 editLimit 과 달리 잔고 정산이 없다(단순 UPDATE).
  if (body.action === 'editConditional') {
    const conditionalId = typeof body.conditionalId === 'string' ? body.conditionalId : '';
    const cond = await env.DB.prepare('SELECT * FROM conditional_orders WHERE id = ? AND user_id = ?')
      .bind(conditionalId, uid)
      .first<ConditionalRow>();
    if (!cond) return bad('주문을 찾을 수 없음', 404);
    const isOx = isVirtualSymbol(cond.symbol);

    // 안 보낸 필드는 기존 값 유지.
    let triggerPrice = body.triggerPrice != null && body.triggerPrice !== '' ? Number(body.triggerPrice) : cond.trigger_price;
    if (!(triggerPrice > 0) || !isFinite(triggerPrice)) return bad('트리거 가격 오류');
    if (isOx) triggerPrice = roundVirtual(triggerPrice);
    const size = clampOrderSize(body.size != null && body.size !== '' ? Number(body.size) : cond.size);
    if (badSize(size)) return bad('수량 오류');
    const triggerDir = body.triggerDir != null && body.triggerDir !== '' ? String(body.triggerDir) : cond.trigger_dir;
    if (triggerDir !== 'above' && triggerDir !== 'below') return bad('트리거 방향 오류');
    const leverage = body.leverage != null && body.leverage !== '' ? Math.round(Number(body.leverage)) : cond.leverage;
    if (!(leverage >= 1 && leverage <= 250)) return bad('레버리지 1~250');
    const repeating = body.repeating === undefined ? !!cond.repeating : body.repeating === true || body.repeating === 1;

    const rep = parseRepeatOpts(body, triggerPrice, triggerDir, isOx, {
      repeatMode: repeatModeOf(cond),
      rearmPrice: cond.rearm_price ?? null,
      cooldownMs: cond.cooldown_ms ?? 0,
      maxFills: cond.max_fills ?? null,
    });
    if (typeof rep === 'string') return bad(rep);
    const done = cond.fill_count ?? 0;
    if (rep.maxFills != null && rep.maxFills <= done)
      return bad(`최대 실행 횟수는 이미 실행한 횟수(${done}회)보다 커야 합니다`);

    // ⚠ armed=1 로 되살린다 — 재무장 대기 중에 조건을 고쳤는데 계속 잠들어 있으면 "수정했는데 안 걸린다"가 된다.
    const upd = await env.DB.prepare(
      'UPDATE conditional_orders SET trigger_price = ?, size = ?, trigger_dir = ?, leverage = ?, repeating = ?, repeat_mode = ?, rearm_price = ?, cooldown_ms = ?, max_fills = ?, armed = 1 WHERE id = ? AND user_id = ?',
    )
      .bind(
        triggerPrice,
        size,
        triggerDir,
        leverage,
        repeating ? 1 : 0,
        rep.repeatMode,
        rep.rearmPrice,
        rep.cooldownMs,
        rep.maxFills,
        conditionalId,
        uid,
      )
      .run();
    if (upd.meta.changes !== 1) return bad('주문을 찾을 수 없음', 404); // 그 사이 체결/취소됨

    // 수정 직후 재평가 — 새 조건을 이미 만족하면 그 자리에서 체결(conditionalOpen 과 동일).
    const marks = await checkTriggers(env, uid, undefined, { q: POLL_FILL_Q });
    return json(await loadState(env, uid, marks, since));
  }

  if (body.action === 'cancelConditional') {
    const marks = await checkTriggers(env, uid);
    const conditionalId = typeof body.conditionalId === 'string' ? body.conditionalId : '';
    const cond = await env.DB.prepare('SELECT id FROM conditional_orders WHERE id = ? AND user_id = ?')
      .bind(conditionalId, uid)
      .first<{ id: string }>();
    if (!cond) return bad('주문을 찾을 수 없음', 404);
    // 증거금을 잠그지 않았으므로 환불 없음, 행만 삭제.
    await env.DB.prepare('DELETE FROM conditional_orders WHERE id = ? AND user_id = ?').bind(conditionalId, uid).run();
    return json(await loadState(env, uid, marks, since));
  }

  if (body.action === 'setSlTp') {
    const positionId = typeof body.positionId === 'string' ? body.positionId : '';
    // 트리거 점검이 읽은 포지션을 그대로 쓴다(평가가 뭔가 바꿨을 수 있으면 다시 읽는다 — § scanTriggers fresh)
    const scan = await scanTriggers(env, uid, undefined, { q: ACTION_FILL_Q });
    const marks = scan.prices;
    const pos =
      (scan.fresh
        ? scan.fresh.positions.find((p) => p.id === positionId)
        : await env.DB.prepare('SELECT * FROM positions WHERE id = ? AND user_id = ?').bind(positionId, uid).first<PositionRow>()) ?? null;
    if (!pos) return bad('포지션을 찾을 수 없음', 404);

    const stopLoss = num(body.stopLoss);
    const takeProfit = num(body.takeProfit);
    // ⚠⚠ **진입가가 아니라 지금 가격** 기준으로 검증한다(2026-10-01). 예전엔 진입가와만 비교해서, 손실 중인 롱(진입 100·
    // 현재 90)에 손절 99.9 를 걸 수 있었다 — 다음 평가에서 즉시 발동해 **99.9 에 청산**됐다(손실 −10 이 −0.1 로, 화면
    // 조작만으로 손실을 지우는 구멍). 거래소처럼 롱 손절은 현재가 아래·익절은 위여야 한다(숏은 반대). 현재가 위의 손절
    // (수익을 잠그는 트레일링)은 이제 허용된다.
    const mark = marks[pos.symbol] ?? (await fetchPrice(env, pos.symbol));
    if (!validSlTp(pos.side, mark, stopLoss, takeProfit)) return bad(SLTP_MSG);

    // 응답용 계정 읽기도 같은 batch 끝에(§ spot.ts FillIO.tail)
    const res = await env.DB.batch([
      env.DB.prepare('UPDATE positions SET stop_loss = ?, take_profit = ? WHERE id = ? AND user_id = ?').bind(stopLoss, takeProfit, positionId, uid),
      ...stateReadStmts(env, uid, since),
    ]);
    const after = parseStateRows(res.slice(1));
    return json(await loadState(env, uid, marks, since, after.snapshot, after.head));
  }

  return bad('알 수 없는 action');
}
