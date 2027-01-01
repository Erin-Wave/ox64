// 서버 권위 백엔드(/api/*, Cloudflare Pages Functions + D1) 클라이언트.
// 잔고/체결/손익은 서버가 계산하므로 프론트는 요청·표시만 담당한다.

import type { Candle, Side } from '@/types';
import type { CoinList } from '@/store/useCoinStore';

export interface ApiPosition {
  id: string;
  symbol: string;
  side: Side;
  entryPrice: number;
  size: number;
  leverage: number;
  /** 실제로 잠긴 증거금(없으면 진입가×수량÷레버리지로 근사 — 배포 직후 옛 응답) */
  margin?: number;
  openedAt: number;
  stopLoss: number | null;
  takeProfit: number | null;
}
export interface ApiOrder {
  id: string;
  symbol: string;
  side: Side;
  price: number;
  size: number;
  leverage: number;
  // convert = USDT↔원화 환전 기록(symbol USDTKRW, price=환율, size=USDT) · delist = 가상 코인 상폐 때의 정산(price=정산가)
  kind: 'open' | 'close' | 'liquidation' | 'convert' | 'delist';
  pnl: number | null;
  createdAt: number;
}
export interface ApiPendingOrder {
  id: string;
  symbol: string;
  side: Side;
  size: number;
  leverage: number;
  limitPrice: number;
  /** 이 주문에 잠긴 증거금(지정가 청산은 0). 없으면 지정가×수량÷레버리지로 근사 */
  margin?: number;
  stopLoss: number | null;
  takeProfit: number | null;
  createdAt: number;
  reduceOnly: boolean; // true 면 지정가 "청산" 주문(체결 시 반대 포지션을 줄인다)
}
export interface ApiConditionalOrder {
  id: string;
  symbol: string;
  side: Side;
  size: number; // 1회성=남은(미체결) 목표 수량 / 무한=1회 실행 수량
  leverage: number;
  triggerPrice: number;
  triggerDir: 'above' | 'below'; // 'above'=가격 이상, 'below'=가격 이하가 되면 시장가 진입
  createdAt: number;
  /** 무한(반복) 조건부 — 체결돼도 주문이 사라지지 않는다 */
  repeating: boolean;
  /** 'continuous'=조건이 참인 동안 계속 실행(폴링마다) / 'rearm'=되돌아왔다 다시 트리거될 때만 */
  repeatMode: 'continuous' | 'rearm';
  /** (rearm 전용) true=트리거 대기 / false=재무장 대기(가격이 rearmPrice 로 돌아와야 다시 무장) */
  armed: boolean;
  rearmPrice: number | null; // null 이면 트리거 가격에서 재무장
  cooldownMs: number; // (continuous 전용) 최소 재실행 간격(0=폴링마다)
  lastFillAt: number | null;
  fillCount: number; // 지금까지 실행된 횟수
  maxFills: number | null; // 최대 실행 횟수(null=무제한)
}
export interface AppState {
  name: string;
  balance: number;
  /** 원화 지갑(빗썸 원화 마켓 담보, USDT 지갑과 분리된 크로스) — 구버전 서버 응답엔 없을 수 있다 */
  krwBalance?: number;
  refillsLeft: number;
  /** VIP 등급(상한 없음) — 누적 거래대금에서 서버가 파생. 수수료율/진행도 표시에 사용 */
  vipTier: number;
  feeRate: number;
  vipNextAt: number | null;
  /** 현재 등급 구간의 하한(진행률 계산용) — 등급이 무한이라 표에서 찾아 쓸 수 없다 */
  vipFrom: number;
  /** 등급표 — 무한 등급이라 **현재 등급 주변 창**만 온다(서버가 내려줌, 클라에 중복 정의 금지) */
  vipTiers: { tier: number; minVolume: number; rate: number }[];
  /** 등급 곡선 파라미터(한 등급당 거래대금 배수·수수료 배수) — 모달 설명 문구용 */
  vipCurve?: { baseVolume: number; growth: number; decay: number; minRate: number };
  totalVolume: number;
  totalFees: number;
  positions: ApiPosition[];
  orders: ApiOrder[];
  /** true 면 `orders` 는 전체 목록이 아니라 **증분**이다(§ loadState ordersSince) — 교체하지 말고 합칠 것.
   * 폴링마다 같은 50건을 다시 읽지 않으려는 것이고, 경계 1건이 중복으로 올 수 있어 id 로 걸러야 한다. */
  ordersPartial?: boolean;
  pendingOrders: ApiPendingOrder[];
  conditionalOrders: ApiConditionalOrder[];
  // 보유/미체결 심볼의 서버 마크가격 맵 — 클라가 서버와 동일 시세로 청산가/평가자산을 즉시 계산하게 한다
  // (OX 를 보고 있지 않아도 그 포지션 청산가가 계산되고, 진입 직후 청산가가 바로 표시됨).
  markPrices?: Record<string, number>;
  /** 가상 코인 목록(상장·상폐 일정 포함, § store/useCoinStore.ts). null = 서버가 못 읽었다(가진 목록을 그대로 쓴다). */
  coins?: CoinList | null;
  /** 코인 관리 화면을 쓸 수 있는 계정인가(서버 비밀값 COIN_ADMINS) — 메뉴를 보일지 정할 뿐, 권한은 서버가 요청마다 다시 본다. */
  coinAdmin?: boolean;
  /** 시장가가 요청 수량을 다 못 채웠을 때의 안내(호가 물량 부족·증거금 한도) — 에러가 아니다(체결된 만큼은 반영됐다). 주문 응답에만 온다. */
  notice?: string;
}
export interface LeaderRow {
  name: string;
  balance: number;
  equity: number;
  unrealized: number;
  openCount: number;
  isMe: boolean;
  vipTier: number;
}

/** 코인 관리 화면의 한 줄(§ functions/api/coins.ts). */
export interface CoinAdminRow {
  symbol: string;
  price: number;
  listAt: number | null;
  listPrice: number | null;
  delistAt: number | null;
  settlePrice: number | null;
  positions: number;
  orders: number;
}
export interface CoinAdminState {
  max: number; // 동시에 둘 수 있는 가상 코인 수
  rows: CoinAdminRow[];
  coins: CoinList | null;
}
/** 시각(ms)을 안 주면 지금 바로. */
export type CoinAction =
  | { action: 'list'; name: string; price: number; at?: number }
  | { action: 'unlist'; symbol: string }
  | { action: 'delist'; symbol: string; at?: number }
  | { action: 'undelist'; symbol: string };

/** 거래소가 수수료로 벌어들인 총액(봇/유저 분리) — /api/leaderboard 가 함께 내려준다. */
export interface FeeRevenue {
  total: number;
  fromBots: number;
  fromUsers: number;
  volume: number;
}

export interface SpotBookLevel {
  /** 이 가격대에 내가 걸어둔 물량(호가창에서 내 주문을 표시하기 위해 서버가 따로 합산해 내려준다) */
  mine?: number;
  price: number;
  size: number;
}
export interface SpotTrade {
  id: string;
  price: number;
  size: number;
  takerSide: 'buy' | 'sell' | null;
  createdAt: number;
}
/** OX/USDT 시장 전체 표시용 데이터(호가창/체결내역) — 유저 개인 데이터 아님, 봇이 만든 합성 시장. */
export interface SpotState {
  book: { bids: SpotBookLevel[]; asks: SpotBookLevel[] };
  trades: SpotTrade[];
}

/** HTTP 상태를 담는 API 에러 — 401(인증만료)과 일시적 네트워크/5xx 오류를 구분하기 위함.
 * (일시 오류에 세션을 끊으면 쿠키가 멀쩡해도 로그인 화면으로 튕기므로.) */
export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/** 요청 하나의 최대 대기(ms). ⚠ 거래 액션은 한 줄로 차례로 나가므로(§ useTradingStore enqueue) 멈춘 요청 하나가 뒤의 주문·
 * 청산(F8 포함)을 전부 막았다 — 그 사이 누른 키는 쌓였다가 한참 뒤 다른 가격에 한꺼번에 나갔다(2026-10-01). 서버 쪽 정상 처리는
 * 길어야 몇 초다(외부 시세 폴백 2.5초 × 몇 단계). ⚠ 시간이 지나 끊겨도 서버는 이미 처리했을 수 있다 — 메시지가 그렇게 말한다. */
const REQUEST_TIMEOUT_MS = 20_000;

async function req<T>(path: string, opts: RequestInit = {}): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  const timedOut = () => new ApiError('응답이 너무 늦어 기다리지 않았습니다 — 처리됐을 수 있으니 목록을 확인하세요', 0);
  // ⚠ 시간 제한은 **본문까지 다 읽을 때까지**(2026-11-18) — 예전엔 헤더가 오자마자 타이머를 풀어서, 헤더 뒤에 망이 끊기면(폰 망 전환)
  //   `res.json()` 이 끝없이 기다렸고 거래 줄 전체(뒤의 주문·F8)가 멈췄다. 본문을 읽다 끊기면 그 실패를 `{}` 성공으로 삼키지 않는다.
  try {
    let res: Response;
    try {
      res = await fetch(`/api${path}`, {
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        ...opts,
        signal: ctrl.signal,
      });
    } catch (e) {
      if (ctrl.signal.aborted) throw timedOut();
      throw e;
    }
    const data = (await res.json().catch(() => {
      if (ctrl.signal.aborted) throw timedOut();
      // ⚠ 성공 응답의 본문을 끝까지 못 읽었으면(망 끊김) `{}` 성공으로 삼키지 않는다(2026-12-02) — 예전엔 apply({}) 가
      //   "Cannot read properties of undefined" 로 터져 "처리됐을 수 있다"는 안내 없이 다시 누르게 만들었다(중복 주문).
      if (res.ok) throw new ApiError('응답을 끝까지 받지 못했습니다 — 처리됐을 수 있으니 목록을 확인하세요', 0);
      return {};
    })) as T & { error?: string };
    if (!res.ok) throw new ApiError(data.error || `HTTP ${res.status}`, res.status);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// ── 주문내역 증분 조회 커서(§ functions/_shared.ts loadState ordersSince) ─────────────────────
// 액션 응답(POST /api/order)도 계정 상태를 통째로 돌려주는데, 예전엔 커서를 안 실어서 **액션마다 주문
// 50행을 다시 읽었다**(prod 실측 하루 759회 × 50행 = 3.8만 행 — 폴링에선 이미 없앤 낭비가 액션 경로에만
// 남아 있었다). 스토어가 상태를 받을 때마다(§ useTradingStore.apply) 이 커서를 갱신하고, 모든 주문
// 액션이 그 값을 함께 보낸다.
// ⚠ 여기 두는 이유: api.ts 는 스토어를 import 하지 않는다(그 방향이면 순환). 그래서 스토어가 밀어넣는다.
// ⚠ 커서를 모르면 undefined → 서버가 전체 목록을 준다(최초 로드·로그인·리필. 드문 전체 응답이
//   증분 병합이 어긋났을 때의 자기 복구 지점도 된다).
let ordersCursor: number | undefined;

/** 스토어가 계정 상태를 받을 때마다 최신 주문 시각을 여기 반영한다(되돌아가지 않게 단조 증가). */
export function setOrdersCursor(createdAt?: number) {
  if (createdAt == null) ordersCursor = undefined;
  else if (ordersCursor == null || createdAt > ordersCursor) ordersCursor = createdAt;
}

/** POST /api/order 공통 — 증분 커서를 항상 함께 보낸다. */
const orderReq = (body: Record<string, unknown>) =>
  req<AppState>('/order', { method: 'POST', body: JSON.stringify({ ...body, ordersSince: ordersCursor }) });

export const api = {
  login: (name: string, passcode: string) =>
    req<AppState>('/login', { method: 'POST', body: JSON.stringify({ name, passcode }) }),
  logout: () => req<{ ok: boolean }>('/logout', { method: 'POST' }),
  /** ordersSince = 클라가 가진 가장 최근 주문의 createdAt. 주면 그 이후 주문만 증분으로 받는다
   * (응답 `ordersPartial=true`). 안 주면 전체(최초 로드·새로고침·액션 응답). */
  state: (ordersSince?: number) =>
    req<AppState>(ordersSince ? `/state?ordersSince=${ordersSince}` : '/state'),
  open: (p: { symbol: string; side: Side; size: number; leverage: number; stopLoss?: number | null; takeProfit?: number | null }) =>
    orderReq({ action: 'open', ...p }),
  close: (positionId: string, size?: number) =>
    orderReq({ action: 'close', positionId, size }),
  limitClose: (positionId: string, size: number, limitPrice: number) =>
    orderReq({ action: 'limitClose', positionId, size, limitPrice }),
  limitOpen: (p: {
    symbol: string;
    side: Side;
    size: number;
    leverage: number;
    limitPrice: number;
    stopLoss?: number | null;
    takeProfit?: number | null;
  }) => orderReq({ action: 'limitOpen', ...p }),
  /** 분할 지정가 — 시작가~끝가 사이에 총 수량(size)을 균등 분배해 한 번에 건다. **분할 수는 서버가 정한다**(간격 ≥ max(호가 단위,
   * 가격의 0.1%), 남은 대기 주문 자리까지). tickDp = 실제 코인 호가 소수 자릿수(다리 가격을 거기 맞춘다). */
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
  }) => orderReq({ action: 'limitRange', ...p }),
  cancelLimit: (pendingId: string) =>
    orderReq({ action: 'cancelLimit', pendingId }),
  /** 미체결 전부 취소(잠긴 증거금은 각 지갑으로 환불). */
  cancelAllLimits: () => orderReq({ action: 'cancelAllLimits' }),
  editLimit: (pendingId: string, p: { limitPrice?: number; size?: number }) =>
    orderReq({ action: 'editLimit', pendingId, ...p }),
  setSlTp: (positionId: string, p: { stopLoss: number | null; takeProfit: number | null }) =>
    orderReq({ action: 'setSlTp', positionId, ...p }),
  conditionalOpen: (p: {
    symbol: string;
    side: Side;
    size: number;
    leverage: number;
    triggerPrice: number;
    triggerDir: 'above' | 'below';
    /** true 면 무한(반복) 조건부 — 체결돼도 사라지지 않는다 */
    repeating?: boolean;
    /** 'continuous'(기본)=조건이 참인 동안 계속 / 'rearm'=되돌아왔다 다시 트리거될 때만 */
    repeatMode?: 'continuous' | 'rearm';
    /** (rearm) 재무장 가격(생략=트리거 가격). below 면 트리거 이상, above 면 트리거 이하여야 함 */
    rearmPrice?: number | null;
    /** (continuous) 최소 재실행 간격(초, 0=폴링마다) */
    cooldownSec?: number | null;
    /** 최대 실행 횟수(생략/null=무제한) */
    maxFills?: number | null;
  }) => orderReq({ action: 'conditionalOpen', ...p }),
  /** 조건부 주문 수정 — 보낸 필드만 바뀐다(증거금을 잠그지 않는 주문이라 정산 없이 UPDATE) */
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
  ) => orderReq({ action: 'editConditional', conditionalId, ...p }),
  cancelConditional: (conditionalId: string) =>
    orderReq({ action: 'cancelConditional', conditionalId }),
  refill: () => req<AppState>('/refill', { method: 'POST' }),
  /** USDT ↔ 원화 지갑 환전(수수료 0, 환율은 서버가 빗썸에서 받는다 — 여기서 보내지 않는다). */
  convert: (from: 'USDT' | 'KRW', amount: number) =>
    req<AppState>('/convert', { method: 'POST', body: JSON.stringify({ from, amount, ordersSince: ordersCursor }) }),
  /** 가상 코인 상장·상폐(운영자 계정만) — 응답은 언제나 바뀐 뒤의 전체 상태. */
  coins: () => req<CoinAdminState>('/coins'),
  coinAction: (a: CoinAction) => req<CoinAdminState>('/coins', { method: 'POST', body: JSON.stringify(a) }),
  leaderboard: () => req<{ leaderboard: LeaderRow[]; revenue: FeeRevenue }>('/leaderboard'),
  spotState: (pair: string) => req<SpotState>(`/spot?pair=${encodeURIComponent(pair)}`),
  /** ⚠ **통합 폴링**(§ functions/api/state.ts `?tick=`) — 호가·체결·캔들(+선택적으로 계정 상태)을
   * **한 요청**으로 받는다. 예전엔 이 셋이 각자 폴링해서 OX 화면 1인이 시간당 8,640요청이었고, 그게
   * 무료 플랜(하루 10만 요청)에서 "하루 총 시청 시간 11.4시간"이라는 천장을 만들었다.
   * `state` 는 매번 받지 않는다 — 매번 받으면 요청은 줄어도 계정 읽기가 2.5배가 되어 읽기 쪽이 손해다. */
  spotTick: (pair: string, o: { interval: string; bars: number; state?: boolean; ordersSince?: number }) =>
    req<{ market: SpotState; candles: Candle[]; state: AppState | null; mark?: number | null }>(
      `/state?tick=${encodeURIComponent(pair)}&interval=${encodeURIComponent(o.interval)}&bars=${o.bars}` +
        (o.state ? '&state=1' : '') +
        (o.state && o.ordersSince ? `&ordersSince=${o.ordersSince}` : ''),
    ),
  /** OX 캔들. endTimeMs 를 주면 그 시각 "이전" 봉만 — 차트 왼쪽 스크롤 시 과거 구간 이어받기용. */
  // `more` = 더 오래된 봉이 있을 수 있다(서버가 원본 행 상한으로 페이지를 줄였을 때 — 롤업 인터벌은 페이지가 500봉보다 작다).
  // 구버전 서버는 안 보내므로 undefined 면 예전 판정(450봉 미만 = 끝)을 쓴다.
  /** 상장된 전 가상 코인의 현재가·24h 변동 — 한 요청(심볼 선택기, § functions/api/spot.ts loadVirtualStats). */
  spotStats: () => req<{ stats: Record<string, { price: number; changePct: number }> }>('/spot?stats=1'),
  spotCandles: (pair: string, interval: string, limit = 500, endTimeMs?: number) =>
    req<{ candles: Candle[]; more?: boolean }>(
      `/spot?pair=${encodeURIComponent(pair)}&candles=1&interval=${encodeURIComponent(interval)}&limit=${limit}${endTimeMs ? `&endTime=${endTimeMs}` : ''}`,
    ),
};
