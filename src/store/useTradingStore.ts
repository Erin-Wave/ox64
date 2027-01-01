import { create } from 'zustand';
import {
  api,
  ApiError,
  setOrdersCursor,
  type ApiOrder,
  type ApiPendingOrder,
  type ApiConditionalOrder,
  type ApiPosition,
  type AppState,
  type SpotBookLevel,
  type SpotTrade,
  type SpotState,
} from '@/services/api';
import type { Candle, Side } from '@/types';
import { useMarketStore } from '@/store/useMarketStore';
import { useCoinStore } from '@/store/useCoinStore';
import { intervalSec, isVirtualSymbol } from '@/symbols';

/**
 * 모의 트레이딩 상태 (서버 권위).
 * 잔고/포지션/주문의 진실원본은 서버(D1)이고, 스토어는 서버 응답의 캐시일 뿐.
 * 모든 변경은 /api/* 를 거치며 서버가 검증·계산한다 → 클라 조작 무의미.
 */
interface TradingState {
  ready: boolean; // 초기 세션 확인 완료
  authed: boolean;
  name: string | null;
  balance: number;
  /** 원화 지갑 — 원화 심볼(BTCKRW 등)의 크로스 담보. USDT 지갑과 분리돼 있고 환전으로만 오간다. */
  krwBalance: number;
  refillsLeft: number;
  // VIP 등급(누적 거래대금에서 서버가 파생) + 그 등급의 수수료율. 헤더 뱃지·주문 수수료 예상액 표시용.
  vipTier: number;
  feeRate: number;
  vipNextAt: number | null;
  vipFrom: number;
  vipTiers: { tier: number; minVolume: number; rate: number }[];
  vipCurve: { baseVolume: number; growth: number; decay: number; minRate: number } | null;
  totalVolume: number;
  totalFees: number;
  /** 코인 관리 화면(CoinAdmin)을 쓸 수 있는 계정인가 */
  coinAdmin: boolean;
  positions: ApiPosition[];
  orders: ApiOrder[];
  pendingOrders: ApiPendingOrder[];
  conditionalOrders: ApiConditionalOrder[];
  // 서버가 내려준 보유 심볼 마크가격(크로스 가용 증거금 계산용 — 서버 강제청산/증거금 판정과 동일 시세).
  markPrices: Record<string, number>;
  busy: boolean;
  error: string | null;
  /** 주문은 들어갔지만 일부만 체결된 안내(서버 `notice` — 시장가는 호가 물량만큼만 체결된다). error 와 같은 자리에 중립색으로. */
  notice: string | null;

  // OX/USDT 는 다른 심볼과 동일하게 레버리지로 거래된다(positions/orders 공용) — 이 두 필드는
  // 호가창·체결내역 "표시용" 시장 데이터일 뿐(유저 개인 데이터 아님, 봇이 만든 합성 시장).
  spotBook: { bids: SpotBookLevel[]; asks: SpotBookLevel[] };
  spotTrades: SpotTrade[];
  /** 위 호가·체결이 **어느 가상 코인의 것인지**('' = 비어 있음). ⚠ 받는 쪽(useTradeTape·OrderBook)이 이걸
   * 현재 심볼과 대조하지 않으면, 심볼을 바꾼 직후 첫 렌더에서 **이전 코인의 체결이 새 코인의 체결 버퍼로
   * 병합**되어 영영 남는다(OX→EW, OX→BTC→EW — spotTrades 는 폴링이 멈춰도 그대로 남아 있다). */
  spotPair: string;
  /** 통합 폴링이 받아온 **최근 N봉**(§ spotTick). 차트가 자기 배열에 병합해 그린다 — 전체 목록이 아니다. */
  spotCandles: Candle[];
  /** 위 봉들이 갱신된 시각(ms). 차트가 "새 데이터인가"를 이걸로 판단한다(배열 비교 대신). */
  spotCandlesAt: number;
  /** 위 봉들이 **어느 페어·인터벌의 것인지**(`pair|interval`). ⚠ 차트가 이걸 대조하지 않으면 인터벌을
   * 바꾼 직후 한 프레임 동안 **이전 인터벌의 봉**을 새 인터벌인 것처럼 그린다(효과 실행 순서상 차트가
   * 먼저 돌고 폴링의 초기화가 나중에 오기 때문). */
  spotCandlesKey: string;
  /** 계정 상태를 마지막으로 반영한 시각(ms) — useTriggerPoll 이 중복 폴링을 건너뛰는 데 쓴다. */
  stateAt: number;

  init: () => Promise<void>;
  login: (name: string, passcode: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  openMarket: (p: {
    symbol: string;
    side: Side;
    size: number;
    leverage: number;
    stopLoss?: number | null;
    takeProfit?: number | null;
  }) => Promise<void>;
  closePosition: (id: string, size?: number) => Promise<void>;
  /** 전부 청산 — 아직 안 보낸 진입 주문을 버리고, 지금 처리 중인 요청이 끝나는 대로 **그때의** 포지션을 전부 시장가로(§ closeAllPositions). */
  closeAllPositions: () => Promise<void>;
  limitClose: (positionId: string, size: number, limitPrice: number) => Promise<void>;
  limitOpen: (p: {
    symbol: string;
    side: Side;
    size: number;
    leverage: number;
    limitPrice: number;
    stopLoss?: number | null;
    takeProfit?: number | null;
  }) => Promise<void>;
  /** 분할 지정가(시작가~끝가에 총 수량 균등 분배, 분할 수는 서버가 자동으로) */
  limitRange: (p: {
    symbol: string;
    side: Side;
    size: number;
    leverage: number;
    startPrice: number;
    endPrice: number;
    tickDp?: number;
    stopLoss?: number | null;
    takeProfit?: number | null;
  }) => Promise<void>;
  cancelLimit: (pendingId: string) => Promise<void>;
  /** 미체결 전부 취소 */
  cancelAllLimits: () => Promise<void>;
  editLimit: (pendingId: string, p: { limitPrice?: number; size?: number }) => Promise<void>;
  setSlTp: (positionId: string, p: { stopLoss: number | null; takeProfit: number | null }) => Promise<void>;
  conditionalOpen: (p: {
    symbol: string;
    side: Side;
    size: number;
    leverage: number;
    triggerPrice: number;
    triggerDir: 'above' | 'below';
    repeating?: boolean; // 무한(반복) 조건부
    repeatMode?: 'continuous' | 'rearm';
    rearmPrice?: number | null;
    cooldownSec?: number | null;
    maxFills?: number | null;
  }) => Promise<void>;
  editConditional: (
    conditionalId: string,
    p: {
      triggerPrice?: number;
      size?: number;
      triggerDir?: 'above' | 'below';
      leverage?: number;
      repeating?: boolean;
      repeatMode?: 'continuous' | 'rearm';
      rearmPrice?: number | null;
      cooldownSec?: number | null;
      maxFills?: number | null;
    },
  ) => Promise<void>;
  cancelConditional: (conditionalId: string) => Promise<void>;
  refill: () => Promise<void>;
  /** USDT ↔ 원화 지갑 환전. 성공하면 true(모달이 닫을지 판단). 실패 사유는 `error`. */
  convert: (from: 'USDT' | 'KRW', amount: number) => Promise<boolean>;

  spotRefresh: (pair: string) => Promise<void>;
  /** 호가·체결·캔들(+주기적으로 계정 상태)을 **한 요청**으로 갱신한다(§ api.spotTick). */
  spotTick: (pair: string, interval: string) => Promise<void>;
  /** 페어를 바꿀 때 이전 코인의 호가/체결을 즉시 비운다(§ useSpotPoll). */
  spotClear: () => void;
}

/** 증분으로 받은 주문들을 기존 목록 앞에 붙인다(둘 다 최신순). 중복 id 는 새 쪽을 남기고,
 * 서버가 주는 것과 같은 50건으로 자른다 — 그 이상은 어차피 화면에 안 쓰고 메모리만 먹는다. */
const ORDER_HISTORY_MAX = 50;
function mergeOrders(fresh: AppState['orders']): AppState['orders'] {
  const prev = useTradingStore.getState().orders;
  if (prev.length === 0) return fresh;
  const seen = new Set(fresh.map((o) => o.id));
  return [...fresh, ...prev.filter((o) => !seen.has(o.id))].slice(0, ORDER_HISTORY_MAX);
}

function apply(set: (s: Partial<TradingState>) => void, st: AppState) {
  // ⚠ 코인 목록을 먼저 — `authed` 가 되어 거래 화면이 처음 그려질 때 이미 알고 있어야 한다(모르면 상장 전 코인을 폴링한다).
  const first = useCoinStore.getState().at === 0;
  useCoinStore.getState().feed(st.coins);
  // 지난번에 보던 가상 코인이 그 사이 사라졌으면(상폐 뒤 기록까지 정리됨) BTC 로 연다 — 보고 있는 중에 사라진 건 안내를 띄운 채 둔다
  const { at, coins } = useCoinStore.getState();
  const shown = useMarketStore.getState().symbol;
  if (first && at && isVirtualSymbol(shown) && !coins.some((c) => c.symbol === shown)) useMarketStore.getState().setSymbol('BTCUSDT');
  const orders = st.ordersPartial ? mergeOrders(st.orders) : st.orders;
  // 증분 조회 커서를 갱신한다 — 다음 폴링뿐 아니라 **주문 액션 응답까지** 이 커서로 증분을 받는다
  // (§ api.ts setOrdersCursor: 액션마다 주문 50행을 다시 읽던 낭비 제거).
  setOrdersCursor(orders[0]?.createdAt);
  set({
    authed: true,
    name: st.name,
    balance: st.balance,
    krwBalance: st.krwBalance ?? 0,
    refillsLeft: st.refillsLeft,
    vipTier: st.vipTier ?? 0,
    feeRate: st.feeRate ?? 0.0003,
    vipNextAt: st.vipNextAt ?? null,
    vipFrom: st.vipFrom ?? 0,
    vipTiers: st.vipTiers ?? [],
    vipCurve: st.vipCurve ?? null,
    totalVolume: st.totalVolume ?? 0,
    totalFees: st.totalFees ?? 0,
    coinAdmin: st.coinAdmin ?? false,
    positions: st.positions,
    // ⚠ 증분 응답이면 기존 목록에 합친다(§ api.ts ordersPartial). 서버가 경계를 `>=` 로 잡아 마지막
    // 1건이 중복으로 올 수 있으므로 id 로 거른다 — 같은 밀리초에 두 건이 체결돼도 안 새게 하려는 것.
    orders,
    pendingOrders: st.pendingOrders,
    conditionalOrders: st.conditionalOrders ?? [],
    markPrices: st.markPrices ?? {},
    // ⚠ 여기서 error 를 지우지 않는다(2026-10-01) — 폴링 응답이 2.5초 안에 방금 실패한 주문의 사유를 지워 버렸다. 에러는 다음
    // 액션 묶음이 시작될 때(§ action) 지운다.
    stateAt: Date.now(), // useTriggerPoll 이 "방금 갱신됐으니 건너뛰자"를 판단하는 기준
  });
  // 서버 마크가격을 가격 맵에 시드 — 보유 심볼(OX 포함, 현재 보고 있지 않아도)의 청산가/미실현PnL 이
  // 폴링을 기다리지 않고 즉시, 그리고 서버 강제청산 판정과 동일한 시세로 계산된다(청산가 안 찍히던 버그 수정).
  if (st.markPrices) {
    const setPrice = useMarketStore.getState().setPrice;
    for (const [sym, price] of Object.entries(st.markPrices)) {
      if (typeof price === 'number' && isFinite(price) && price > 0) setPrice(sym, price);
    }
  }
}
// ⚠ 체결 목록을 **0.1초 해상도로 한 건씩 흘려보낸다**(2026-08-19). 봇 틱 하나가 한 번에 6~26건을
// 찍으므로 폴링(1초)마다 그 묶음이 통째로 top 에 꽂혀, 실제로는 초당 여러 건이 흐르는 시장인데도 화면은
// "1초에 한 번 덜컥" 갱신되는 것처럼 보였다. 도착한 묶음을 시간순으로 나눠 내보내면 목록이 실제 테이프처럼
// 흐른다 — **이미 받은 데이터를 순서대로 꺼내는 것이라 서버 요청·D1 읽기·쓰기가 하나도 늘지 않는다**
// (가상 코인은 폴링 주기 자체를 못 줄인다 — 요청 10만/일·쓰기 10만/일 한도, CLAUDE.md §6).
//
// ⚠⚠ **해상도의 상한은 타이머가 아니라 "한 폴링에 오는 체결 건수"다.** 틱당 6~26건이라 0.1초 간격이면
// 스텝당 1~2건 = 사실상 한 건씩 내보내는 것이고, 그보다 잘게 쪼개도 **보여줄 새 체결이 없다**(빈 스텝만
// 늘어 리렌더만 낭비). 그래서 간격은 건수에 맞춰 REVEAL_MIN_GAP_MS~REVEAL_MAX_GAP_MS 사이에서 정한다 —
// 3건이면 0.23초씩(듬성하게 쪼개도 흐름이 끊기지 않게), 8건 이상이면 0.1초씩.
// 대가는 딱 하나: 이번 묶음의 **가장 새 체결이 최대 REVEAL_WINDOW_MS 늦게** 보인다(그동안 헤더 현재가·
// 차트는 예전처럼 즉시 갱신되므로 목록 맨 위가 현재가를 반 박자 뒤따라간다 = 실제 거래소 테이프와 같은 모양).
// 호가 사다리는 봇 틱당 스냅샷이 **하나뿐**이라 여기서 쪼갤 중간 상태가 없다(그대로 1초).
const REVEAL_WINDOW_MS = 700; // 이 안에 묶음을 다 내보낸다(폴링 1초 — 다음 배치가 오기 전에 끝나야 한다)
const REVEAL_MIN_GAP_MS = 100; // 사람 눈에 "흐른다"고 보이는 최소 간격. 더 잘게 쪼갤 데이터가 없다
const REVEAL_MAX_GAP_MS = 250; // 체결이 몇 건뿐일 때도 이보다 듬성해지지 않게(멈춘 것처럼 보인다)
let dripTimer: number | undefined;
function clearDrip() {
  if (dripTimer === undefined) return;
  clearTimeout(dripTimer);
  dripTimer = undefined;
}

/** 새로 온 체결을 시간순으로 조금씩 공개한다. 목록은 최신이 [0] 이라 뒤쪽이 과거다 —
 * 그래서 "앞에서 hidden 개를 뺀 것"이 지금까지 공개된 부분이 된다. */
function dripTrades(set: (s: Partial<TradingState>) => void, incoming: SpotTrade[]) {
  // 새 배치가 왔으면 직전 배치의 남은 스텝은 버린다 — 아직 안 보여준 체결도 이 배치에 들어있다.
  clearDrip();
  const shown = useTradingStore.getState().spotTrades;
  const lastShown = shown[0]?.createdAt ?? 0;
  // ⚠ 식별은 id 가 아니라 **시각(createdAt)** 으로 한다. 봇 테이프는 링 버퍼(TAPE_MAX=400)라 넘칠 때
  // 인덱스가 밀리고, id 가 `t<시각>-<인덱스>` 합성이라 같은 체결의 id 가 폴링마다 바뀐다.
  const firstOld = incoming.findIndex((t) => t.createdAt <= lastShown);
  const fresh = firstOld < 0 ? incoming.length : firstOld;
  // 첫 로드(보여준 게 없음)나 새 체결이 0~1건이면 나눌 이유가 없다.
  if (lastShown === 0 || fresh <= 1) {
    set({ spotTrades: incoming });
    return;
  }
  const gap = Math.min(REVEAL_MAX_GAP_MS, Math.max(REVEAL_MIN_GAP_MS, Math.round(REVEAL_WINDOW_MS / fresh)));
  const per = Math.max(1, Math.ceil(fresh / Math.max(1, Math.floor(REVEAL_WINDOW_MS / gap))));
  // ⚠ 같은 ms 의 체결은 한 스텝에 같이 보낸다(2026-11-18) — 봇 한 틱이 10건을 넘기면 10ms 창에 몰려 시각이 겹치는데(§ spot.ts
  //   TICK_PRINT_SPAN_MS), 그 묶음이 스텝 경계에서 갈리면 체결 테이프(useMarketStore.mergeTrades)가 "마지막으로 받은 시각보다 나중"만
  //   받아서 나머지를 영영 버렸다(20건 중 3건꼴). 경계를 더 새 쪽(앞)으로 당겨 묶음 전체가 함께 나오게 한다.
  const alignTie = (h: number) => {
    while (h > 0 && incoming[h - 1].createdAt === incoming[h].createdAt) h--;
    return h;
  };
  let hidden = alignTie(fresh - per); // 첫 스텝은 즉시 — 목록이 굼뜨게 반응하지 않게
  set({ spotTrades: incoming.slice(hidden) });
  const step = () => {
    hidden = alignTie(Math.max(0, hidden - per));
    set({ spotTrades: incoming.slice(hidden) });
    dripTimer = hidden > 0 ? window.setTimeout(step, gap) : undefined;
  };
  dripTimer = window.setTimeout(step, gap);
}

// ── 거래 액션은 한 줄로 세워 **차례로** 보낸다(2026-10-01, "F9 연타가 쿨타임 때문에 씹힌다") ─────────────
// ⚠⚠ 예전엔 요청이 가는 동안(`busy`) 들어온 주문을 **버렸다**(OrderPanel 의 `busy` 가드 + 버튼 disabled) — F9 를 다섯 번
// 치면 두세 건만 들어갔다. 그렇다고 막지 않고 **동시에** 보내면 안 된다: 서버의 물타기 병합은 "포지션을 읽고 → 새 평단·
// 수량·증거금을 계산해 그 값으로 덮어쓰기"라(order.ts open), 같은 포지션에 두 요청이 겹치면 **증거금은 두 번 빠지고
// 수량은 한 번만 늘어나는** 경합이 된다. 그래서 누른 만큼 전부 받되 서버에는 **하나씩** 보낸다(각 요청은 차례가 왔을 때
// 그 시점의 주문 커서로 나간다 — § setOrdersCursor). `busy` = 줄에 남은 액션이 있다(처리 중 포함).
// ⚠ 주문 내용(수량·레버리지·가격)은 **누른 순간**의 값이다 — 호출하는 쪽이 그때 인자를 만들어 넘긴다.
// ⚠ 액션 응답을 마지막으로 반영한 시각(2026-10-01). 폴링은 액션과 따로 돌아서, **액션보다 먼저 보낸 폴링**의 응답이 액션
// 응답보다 늦게 도착하면 방금 청산한 포지션이 되살아나 보이고 잔고가 옛 값으로 돌아갔다(다음 폴링까지 2.5초). 폴링 응답은
// 보낸 시각이 이 값보다 앞서면 계정 상태를 버린다(호가·캔들은 그대로 반영).
let lastActionAt = 0;
// 로그아웃한 시각 — 그 전에 보낸 요청의 응답(폴링·줄에 남은 액션)이 늦게 와서 `authed: true` 로 옛 계정 화면을 되살리지 않게 버린다.
let lastLogoutAt = 0;
// 마지막으로 반영한 **폴링 계정 상태를 보낸 시각** — 폴링 둘(`refresh` · 통합 폴링 `spotTick` 의 state)이 겹치면 먼저 보낸 응답이 나중에
// 도착해 더 새 상태를 덮을 수 있었다(방금 체결된 포지션이 몇 초 사라짐). 그보다 먼저 보낸 응답의 계정 상태는 버린다.
let lastStateSentAt = 0;
let actionChain: Promise<unknown> = Promise.resolve();
let actionsQueued = 0;
// ── "전부 청산"은 줄 맨 뒤에서 기다리지 않는다(2026-11-20, 제보 "전부 청산이 안 먹힌다") ─────────────────────────────
// 주문은 줄을 서서 하나씩 나가는데(위) 운영에선 가상 코인 주문 하나가 ~2.7초다. 롱을 15번 빠르게 누르고 전부 청산을 누르면 청산이
// 그 15건 뒤에 서서 **40초 동안 포지션이 오히려 커지다가** 그제야 닫혔다(운영 기록: 9,313 × 15 롱이 2.7초 간격으로 들어가고 마지막
// 롱 2.5초 뒤 139,700 청산). 그래서 전부 청산은 **아직 차례가 안 온 진입 주문**(시장가·지정가·분할·조건부)을 보내지 않게 하고
// (`entryEpoch` 를 올리면 줄에 선 진입 주문이 차례가 와도 그냥 넘어간다), 지금 처리 중인 한 건이 끝나는 대로 청산한다.
// 청산·취소·수정 같은 다른 액션은 그대로 간다(위험을 줄이는 쪽이다).
let entryEpoch = 0;
let entriesWaiting = 0; // 줄에 서서 아직 차례가 안 온 진입 주문 수
/** 아직 서버로 안 보낸 진입 주문 수 — 전부 청산 확인창 문구용. */
export const queuedEntryCount = () => entriesWaiting;
function enqueue<T>(set: (s: Partial<TradingState>) => void, run: () => Promise<T>): Promise<T> {
  actionsQueued++;
  set({ busy: true });
  const p = actionChain.then(run);
  actionChain = p.catch(() => undefined); // 한 액션이 실패해도 뒤의 줄은 계속 간다
  return p.finally(() => {
    if (--actionsQueued === 0) set({ busy: false });
  });
}
/** 서버에 상태를 바꾸는 요청 하나 — 응답(새 계정 상태)을 반영하고, 실패하면 사유를 `error` 에 남긴다. */
function action(set: (s: Partial<TradingState>) => void, call: () => Promise<AppState>, entry = false): Promise<void> {
  // ⚠ 에러는 **줄이 비어 있을 때 새로 시작한 액션**만 지운다(2026-10-01) — F9 세 번 중 두 번째가 실패했는데 세 번째가 성공하면서
  // 그 사유를 지워, 한 건이 안 들어간 걸 알 수 없었다.
  const fresh = actionsQueued === 0;
  // ⚠ 로그아웃 판정은 **누른(줄 선) 시각**으로(2026-11-18) — 예전엔 차례가 온 순간의 `Date.now()` 와 비교해서 늘 "로그아웃 뒤"였다
  //   (지나간 로그아웃 시각보다 지금이 항상 늦다). 앞 요청이 멈춘 사이 로그아웃하면 줄에 남은 주문이 그대로 나갔다(다른 이름으로
  //   다시 로그인했으면 그 계정으로).
  const queuedAt = Date.now();
  const epoch = entryEpoch;
  if (entry) entriesWaiting++;
  return enqueue(set, async () => {
    if (entry) entriesWaiting--;
    if (queuedAt < lastLogoutAt) return; // 로그아웃 전에 줄 선 액션 — 보내지 않는다
    if (entry && epoch !== entryEpoch) return; // 이 주문 뒤에 전부 청산이 눌렸다 — 보내지 않는다(§ entryEpoch)
    if (fresh) set({ error: null, notice: null });
    try {
      const st = await call();
      if (queuedAt < lastLogoutAt) return; // 그 사이 로그아웃했다
      apply(set, st);
      lastActionAt = Date.now();
      if (st.notice) showNotice(set, st.notice);
    } catch (e) {
      if (queuedAt >= lastLogoutAt) showError(set, (e as Error).message);
    }
  });
}
/** 액션 실패 사유를 보여 주고 8초 뒤 지운다(그 사이 다른 사유로 바뀌었으면 그대로 둔다) — 폴링이 지우던 시절처럼 금방 사라지지도,
 * 영원히 남지도 않게. */
let errorTimer: ReturnType<typeof setTimeout> | undefined;
function showError(set: (s: Partial<TradingState>) => void, msg: string) {
  set({ error: msg });
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => {
    if (useTradingStore.getState().error === msg) set({ error: null });
  }, 8000);
}
/** 부분 체결 안내 — showError 와 같은 수명(8초). */
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
function showNotice(set: (s: Partial<TradingState>) => void, msg: string) {
  set({ notice: msg });
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    if (useTradingStore.getState().notice === msg) set({ notice: null });
  }, 8000);
}

function applySpot(set: (s: Partial<TradingState>) => void, st: SpotState, pair: string) {
  // ⚠ 늦게 도착한 **이전 코인의 응답**은 버린다 — 심볼을 바꾸기 직전에 보낸 폴링이 전환 뒤에 돌아오면
  // spotClear 로 비운 자리에 이전 코인의 호가·체결이 다시 들어앉는다(체결은 곧장 새 코인 버퍼로 병합된다).
  if (useMarketStore.getState().symbol !== pair) return;
  if (useTradingStore.getState().spotPair !== pair) {
    clearDrip();
    set({ spotTrades: [], spotPair: pair }); // 다른 코인의 목록을 기준으로 "새 체결"을 가리지 않게
  }
  set({ spotBook: st.book });
  dripTrades(set, st.trades);
}

export const useTradingStore = create<TradingState>((set, get) => ({
  ready: false,
  authed: false,
  name: null,
  balance: 0,
  krwBalance: 0,
  refillsLeft: 3,
  vipTier: 0,
  feeRate: 0.0003,
  vipNextAt: null,
  vipFrom: 0,
  vipTiers: [],
  vipCurve: null,
  totalVolume: 0,
  totalFees: 0,
  coinAdmin: false,
  positions: [],
  orders: [],
  pendingOrders: [],
  conditionalOrders: [],
  markPrices: {},
  busy: false,
  error: null,
  notice: null,

  spotBook: { bids: [], asks: [] },
  spotTrades: [],
  spotPair: '',
  spotCandles: [],
  spotCandlesAt: 0,
  spotCandlesKey: '',
  stateAt: 0,

  // 앱 시작 시 기존 세션(쿠키, 30일) 확인 → 유효하면 자동로그인.
  // 401(인증만료)이면 즉시 로그인 화면. 그 외 일시적 오류(네트워크·5xx)는 쿠키가 멀쩡할 수
  // 있으므로 몇 번 재시도한 뒤에야 로그인 화면으로 폴백한다(로드 순간 blip 으로 튕기지 않게).
  init: async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        apply(set, await api.state());
        set({ ready: true });
        return;
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) {
          set({ authed: false, ready: true });
          return;
        }
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1))); // 일시 오류 → 잠시 후 재시도
      }
    }
    set({ authed: false, ready: true }); // 계속 실패 시에만 로그인 화면
  },

  login: async (name, passcode) => {
    set({ busy: true, error: null });
    try {
      const st = await api.login(name, passcode);
      apply(set, st);
    } catch (e) {
      set({ error: (e as Error).message });
      throw e;
    } finally {
      set({ busy: false });
    }
  },

  logout: async () => {
    try {
      await api.logout();
    } catch {
      /* 무시 */
    }
    // 증분 커서도 비운다 — 다음 로그인이 다른 계정일 수 있고, 그때 남은 커서로 증분을 요청하면
    // 빈 목록에 최근 몇 건만 합쳐져 주문내역이 잘려 보인다(로그인 응답은 전체를 주므로 곧 복구되지만
    // 애초에 만들 필요 없는 상태다).
    setOrdersCursor(undefined);
    lastLogoutAt = Date.now();
    clearDrip(); // 남은 체결 흘려보내기 타이머도 멈춘다
    set({
      authed: false,
      error: null, // 로그인 화면에 지난 계정의 거래 에러가 남지 않게
      notice: null,
      busy: false,
      name: null,
      balance: 0,
      krwBalance: 0,
      refillsLeft: 3,
      vipTier: 0,
      feeRate: 0.0003,
      vipNextAt: null,
      vipFrom: 0,
      vipTiers: [],
      vipCurve: null,
      totalVolume: 0,
      totalFees: 0,
      coinAdmin: false,
      positions: [],
      orders: [],
      pendingOrders: [],
      conditionalOrders: [],
      markPrices: {},
      spotBook: { bids: [], asks: [] },
      spotTrades: [],
      spotPair: '',
    });
  },

  refresh: async () => {
    try {
      // 주문내역은 증분으로만 받는다(§ mergeOrders) — 목록이 비어 있으면(최초·로그아웃 후) 전체.
      const since = useTradingStore.getState().orders[0]?.createdAt;
      const sentAt = Date.now();
      const st = await api.state(since);
      // 그 사이 액션 응답·나중에 보낸 폴링이 더 새 상태를 넣었다(또는 로그아웃했다)
      if (sentAt < lastActionAt || sentAt < lastLogoutAt || sentAt < lastStateSentAt) return;
      lastStateSentAt = sentAt;
      apply(set, st);
    } catch (e) {
      // 401(인증만료)일 때만 로그아웃. 일시적 네트워크/5xx 로는 세션을 끊지 않는다
      // (쿠키가 멀쩡한데도 폴링 실패 한 번에 로그인 화면으로 튕기던 문제 → 30일 유지 안 되던 체감의 원인).
      if (e instanceof ApiError && e.status === 401) set({ authed: false });
    }
  },

  // ⚠ 아래 거래 액션은 전부 한 줄(§ enqueue)로 차례로 나간다 — 눌린 건 버리지 않고, 서버엔 동시에 도착하지 않는다.
  // 가격은 보내지 않는다 — 서버가 체결가를 직접 받아 쓴다.
  openMarket: ({ symbol, side, size, leverage, stopLoss, takeProfit }) =>
    action(set, () => api.open({ symbol, side, size, leverage, stopLoss, takeProfit }), true),

  closePosition: (id, size) => action(set, () => api.close(id, size)),

  // 전부 청산(§ entryEpoch) — ① 줄에 선 진입 주문을 버린다 ② 차례가 오면(= 지금 처리 중인 한 건 뒤) **그 순간의** 포지션 목록을 읽어
  // 하나씩 시장가 전량 청산 — 누른 순간의 목록이 아니다(처리 중이던 주문이 새로 연 포지션까지 닫는다). 호가 물량이 모자라면 서버가
  // 있는 만큼만 청산하고 나머지는 남긴다(§4 시장가 = 호가창에 있는 물량만) — 결과를 한 줄로 알린다.
  closeAllPositions: () => {
    const dropped = entriesWaiting;
    entryEpoch++;
    const queuedAt = Date.now();
    return enqueue(set, async () => {
      if (queuedAt < lastLogoutAt) return;
      set({ error: null, notice: null });
      const ids = get().positions.map((p) => p.id);
      let failed = 0;
      let lastErr = '';
      let partial = '';
      for (const id of ids) {
        try {
          const st = await api.close(id);
          if (queuedAt < lastLogoutAt) return;
          apply(set, st);
          lastActionAt = Date.now();
          if (st.notice) partial = st.notice;
        } catch (e) {
          failed++;
          lastErr = (e as Error).message;
        }
      }
      const left = get().positions.length;
      const head = `전부 청산 — 포지션 ${ids.length}개${dropped ? ` · 아직 안 보낸 주문 ${dropped}건은 취소` : ''}`;
      if (failed) showError(set, `${head} · ${failed}개 실패: ${lastErr}`);
      else if (left) showNotice(set, `${head} · ${left}개는 호가 물량이 모자라 일부만 청산됐습니다${partial ? ` (${partial})` : ''}`);
      else showNotice(set, `${head} 청산 완료`);
    });
  },

  limitClose: (positionId, size, limitPrice) => action(set, () => api.limitClose(positionId, size, limitPrice)),

  limitOpen: ({ symbol, side, size, leverage, limitPrice, stopLoss, takeProfit }) =>
    action(set, () => api.limitOpen({ symbol, side, size, leverage, limitPrice, stopLoss, takeProfit }), true),

  limitRange: (p) => action(set, () => api.limitRange(p), true),

  cancelLimit: (pendingId) => action(set, () => api.cancelLimit(pendingId)),

  cancelAllLimits: () => action(set, () => api.cancelAllLimits()),

  editLimit: (pendingId, p) => action(set, () => api.editLimit(pendingId, p)),

  setSlTp: (positionId, p) => action(set, () => api.setSlTp(positionId, p)),

  conditionalOpen: (p) => action(set, () => api.conditionalOpen(p), true),

  editConditional: (conditionalId, p) => action(set, () => api.editConditional(conditionalId, p)),

  cancelConditional: (conditionalId) => action(set, () => api.cancelConditional(conditionalId)),

  refill: () => action(set, () => api.refill()),

  // ⚠ 다른 액션과 같이 로그아웃 뒤 응답은 버리고(안 그러면 로그인 화면에 옛 계정이 되살아난다), 실패 사유는 8초 수명(`showError` —
  //   예전엔 그냥 set 이라 모달을 닫은 뒤에도 주문 패널·토스트에 계속 남았다).
  convert: (from, amount) => {
    const queuedAt = Date.now();
    return enqueue(set, async () => {
      if (queuedAt < lastLogoutAt) return false;
      set({ error: null });
      try {
        const st = await api.convert(from, amount);
        if (queuedAt < lastLogoutAt) return false;
        apply(set, st);
        lastActionAt = Date.now();
        return true;
      } catch (e) {
        if (queuedAt >= lastLogoutAt) showError(set, (e as Error).message);
        return false;
      }
    });
  },

  // ⚠ 가상 코인이 둘 이상이면 심볼을 바꾼 직후 첫 폴링 응답이 오기 전까지 **이전 코인의 호가창이
  // 그대로 보인다**(EW 를 눌렀는데 OX 호가가 잠깐 보이는 식). 값이 아예 없는 게 틀린 값보다 낫다.
  // ⚠ 캔들도 함께 비운다 — 안 비우면 인터벌/심볼을 바꾼 직후 차트가 **이전 조합의 봉**을 한 번 그린다
  // (통합 폴링 응답이 오기 전까지). 차트는 spotCandlesAt 이 0 이면 아무것도 안 그린다.
  spotClear: () => {
    clearDrip(); // 코인이 바뀌었다 — 이전 코인의 남은 슬라이스가 새 목록에 섞이지 않게
    set({ spotBook: { bids: [], asks: [] }, spotTrades: [], spotPair: '', spotCandles: [], spotCandlesAt: 0, spotCandlesKey: '' });
  },

  spotRefresh: async (pair: string) => {
    try {
      applySpot(set, await api.spotState(pair), pair);
    } catch {
      /* 다음 폴링에서 재시도 — 마지막 알려진 값 유지 */
    }
  },

  // ⚠ 통합 폴링(§ api.spotTick) — 예전의 세 폴링(호가 1s · 캔들 1s · 계정 2.5s)을 한 요청으로 합친 것.
  // 두 가지를 여기서 정한다:
  //  (1) **몇 봉을 받을지** — 최초/심볼·인터벌 변경 직후엔 500봉, 그 뒤엔 "마지막 로드 이후 흐른 시간 ÷
  //      인터벌 + 2"봉만. 저장 안 하는 인터벌은 서버가 조회 시 롤업하므로 이 숫자에 배수가 곱해져
  //      읽기 행 수가 된다(30m 이면 ×30) → 작게 유지하는 게 곧 읽기 절감이다.
  //  (2) **계정 상태를 실을지** — 매 틱 실으면 요청은 줄어도 계정 읽기가 2.5배가 되어 손해다. 예전
  //      /api/state 폴링 주기(2.5초)와 비슷하게 STATE_EVERY 틱마다 한 번만 싣는다.
  spotTick: async (pair: string, interval: string) => {
    const st = useTradingStore.getState();
    const key = `${pair}|${interval}`;
    const fresh = tickKey !== key; // 심볼이나 인터벌이 바뀌었다 → 처음부터 다시
    if (fresh) {
      tickKey = key;
      tickCount = 0;
      lastNewestBar = 0;
      refetchPrev = false;
    }
    const sec = intervalSec(interval);
    // ⚠ 평소엔 **진행 중인 봉 1개만**, 봉 경계를 넘었으면 그만큼 더(2026-10-01) — 예전엔 항상 3봉 이상이라 롤업 인터벌(30m ← 1m 30개)에서
    // 1초마다 원본 90행을 읽었다(한 사람이 14시간 켜 두면 하루 읽기 한도). 서버도 목표 봉 구간만 읽는다(§ spot.ts loadSpotCandlesPage).
    const nowSec = Date.now() / 1000;
    const crossed = Math.floor(nowSec / sec) - Math.floor(st.spotCandlesAt / 1000 / sec);
    const bars =
      fresh || st.spotCandlesAt === 0 ? FULL_BARS : Math.min(FULL_BARS, Math.max(POLL_MIN_BARS, crossed + 1, refetchPrev ? 2 : 1));
    refetchPrev = false;
    const wantState = tickCount % STATE_EVERY === 0;
    tickCount++;
    const sentAt = Date.now();
    try {
      const r = await api.spotTick(pair, {
        interval,
        bars,
        state: wantState,
        ordersSince: st.orders[0]?.createdAt,
      });
      applySpot(set, r.market, pair);
      // 응답이 오는 사이 심볼·인터벌이 바뀌었으면(tickKey 가 이미 새 조합) 이 봉들은 이전 조합의 것이다
      if (r.candles.length && tickKey === key) {
        // ⚠ 새 봉이 열렸다(서버 시계 기준) → 다음 폴링은 직전 봉까지 2봉을 받는다(2026-11-18). 몇 봉 받을지는 클라 시계·응답 **도착**
        //   시각으로 정해서, 요청이 봉 경계에 걸치면(서버는 아직 이전 봉, 도착은 다음 봉) 이전 봉의 마지막 ~1초(그 사이 체결·종가)를
        //   다시는 안 받았다. 한 번 더 받는 값은 원본 몇 행.
        const newest = r.candles[r.candles.length - 1].time;
        if (lastNewestBar && newest > lastNewestBar) refetchPrev = true;
        lastNewestBar = newest;
        set({ spotCandles: r.candles, spotCandlesAt: Date.now(), spotCandlesKey: key });
      }
      // ⚠ 가상 코인의 현재가 = 서버 mark(봇 공정가) — 차트는 가상 코인에서 setPrice 를 하지 않는다(Chart.tsx).
      // 봉 종가(마지막 체결가)는 매수면 매도호가·매도면 매수호가에 찍혀 공정가와 반 스프레드쯤 다르고, 그걸
      // 헤더에 넣으면 3초마다 오는 markPrices 와 번갈아 **숫자가 깜빡인다**(고배율이면 손익도 같이 튄다).
      const mark = r.mark ?? r.candles.at(-1)?.close;
      if (typeof mark === 'number' && isFinite(mark) && mark > 0) useMarketStore.getState().setPrice(pair, mark);
      // 액션보다(로그아웃보다·나중에 보낸 다른 폴링보다) 먼저 보낸 응답의 계정 상태는 버린다
      if (r.state && sentAt >= lastActionAt && sentAt >= lastLogoutAt && sentAt >= lastStateSentAt) {
        lastStateSentAt = sentAt;
        apply(set, r.state);
      }
    } catch {
      /* 다음 폴링에서 재시도 — 마지막 알려진 값 유지 */
    }
  },
}));

// ⚠ 통합 폴링의 "이 조합을 언제부터 보고 있나" 추적 — 스토어 상태로 두면 값이 바뀔 때마다 리렌더가
// 나는데, 이건 화면에 안 그려지는 순수 내부 상태다(캔들 요청 폭·계정 상태 주기 계산에만 쓴다).
let tickKey = '';
let tickCount = 0;
let lastNewestBar = 0; // 직전 응답의 가장 새 봉 시각(초) — 커지면 서버에서 새 봉이 열린 것(§ spotTick refetchPrev)
let refetchPrev = false; // 다음 폴링에서 직전 봉까지 한 번 더 받는다
const FULL_BARS = 500; // 최초 로드 폭(차트가 왼쪽으로 스크롤하면 loadOlder 가 더 붙인다)
const POLL_MIN_BARS = 1; // 같은 봉 안이면 진행 중인 봉 하나로 충분하다(경계를 넘으면 위에서 늘어난다)
const STATE_EVERY = 3; // 3틱(≈3초)마다 계정 상태를 함께 받는다 — 예전 /api/state 폴링(2.5초)과 비슷
