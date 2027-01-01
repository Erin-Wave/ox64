// ── Cloudflare Pages Functions 공용 유틸 (서버 권위 백엔드) ──────────────
// 잔고/체결/손익은 전부 서버(D1)에서 계산하고, 체결가는 서버가 바이낸스에서
// 직접 받아 쓴다 → 클라이언트가 가격이나 잔고를 조작해도 반영되지 않는다.

// ⚠ `_budget.ts` 는 이 파일에서 **타입만** import 한다(런타임 순환 없음, 그쪽 todayKst 사본 주석 참고).
import { meterStmt, rowsForFill } from './_budget';

// 최소 D1 타입 (workers-types 의존 없이 배포 가능하게 직접 선언)
export interface D1Result<T = unknown> {
  results: T[];
  success: boolean;
  meta: { changes: number };
}
export interface D1PreparedStatement {
  bind(...vals: unknown[]): D1PreparedStatement;
  first<T = unknown>(col?: string): Promise<T | null>;
  all<T = unknown>(): Promise<D1Result<T>>;
  run<T = unknown>(): Promise<D1Result<T>>;
}
export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec(query: string): Promise<unknown>;
}

export interface Env {
  DB: D1Database;
  SESSION_SECRET: string;
}

export interface Ctx {
  request: Request;
  env: Env;
}

export const SEED_BALANCE = 10_000; // 신규 계정 모의 USDT
export const REFILL_AMOUNT = 10_000;
export const REFILL_DAILY_LIMIT = 3;
/** ⚠ **포지션이 없는** 계좌는 평가자산이 이 값(USDT) 미만이면 바닥난 것으로 본다(2026-11-28). 0 으로만 판정하던 시절엔 원화 지갑의
 * 0.015625원 같은 먼지(USDT 0.00001) 때문에 "자산이 남아 있다"로 거부돼 리필을 영영 못 받았고(q1 — 환전해도 USDT 먼지로 남는다),
 * 화면엔 0.00 이라 "리필이 초기화되지 않는다"로 보였다. 포지션이 있으면 여전히 0 이하만 — 청산 직전 포지션에 리필금이 담보로 들어가면
 * 안 된다(§ refill.ts 감사). 클라 `useEquity` 의 같은 이름 상수와 **같은 값**. */
export const REFILL_DUST_USDT = 1;

// ⚠ 주문 수량 상한 = **부동소수 폭주 방지용 안전장치일 뿐**이고, 실제 한도는 "증거금+수수료 <= 크로스
// 가용"조건이 잡는다. 그래서 이 값은 "정상 거래로 도달할 수 있는 최대"보다 훨씬 크게 잡아야 한다 —
// 예전 1e15(1000조) 는 싼 코인(PEPE 1e-5, OX 하한 1e-4)을 고배율로 잡으면 잔고 1억 USDT 수준에서
// 이미 넘어서, 슬라이더 100% 가 곧 "수량 오류"가 되는 버그였다(그 전엔 1e6 캡이 같은 이유로 문제였다).
// ⚠⚠ 2026-11-28 1e60 → 1e250 — "정상 거래로는 절대 닿지 않는다"던 1e60 에 q1 계정(잔고 2.9e61)이 닿아, 아무리 크게 넣어도 주문이
// 1.00e+60 으로 잘렸다(네 번째 — 1e6 → 1e15 → 1e30 → 1e60). 잔고는 250배 레버리지로 기하급수로 불어나므로 "닿지 않을 만큼"이
// 아니라 **double 이 버티는 만큼** 크게 잡는다: 가격 상한(가상 `VIRTUAL_PRICE_MAX` 1e12, 실제는 그보다 작다) × 1e250 = 명목금액·한 번의
// 손익 ≤ 1e262. 그래서 잔고는 거래 한 번에 많아야 ~1e262 씩 **더해질** 뿐이라 1.8e308 까지 1e46 번이 남는다 — 이 상한이 곧 잔고가
// Infinity 로 넘어가지 않게 막는 장치다(더 올리면 그 여유가 준다). 거래대금(VIP 4^t)·봇 현금·캔들 거래량도 같은 크기로 누적된다.
export const MAX_ORDER_SIZE = 1e250;

/** ⚠ 상한을 넘는 수량은 **거부하지 말고 자른다**(clamp). 예전엔 `size > MAX_ORDER_SIZE` 를 그대로
 * "수량 오류"로 반환했는데, 유저가 입력칸에 자릿수를 길게 넣으면(888…888 39자리) 그게 곧 에러라서
 * "주문이 아예 안 되는" 것처럼 보였다 — 상한은 계산 안전장치일 뿐이므로 사람이 읽을 이유가 없다.
 * 자른 뒤에는 어차피 증거금 가드가 판정한다: 실제 코인은 "증거금이 부족합니다"(정확한 사유),
 * OX/EW 는 감당 가능한 수량으로 클램프해 부분 체결(§4 시장가 매칭). Infinity(자릿수 300+ 나
 * "1e999")도 `> MAX` 가 참이라 여기서 흡수되고, NaN 은 비교가 거짓이라 그대로 통과해
 * order.ts `badSize` 가 잡는다. */
export const clampOrderSize = (size: number) => (size > MAX_ORDER_SIZE ? MAX_ORDER_SIZE : size);

/** 수량 잔여/전량 판정 오차 — **크기에 비례**해야 한다. double 은 유효자리가 ~16자리뿐이라 1e15 개를
 * 여러 청크로 walking 체결하면 합산 오차가 0.1~1 단위로 나온다. 고정 1e-9 로 비교하면 그 먼지가
 * "아직 안 채워진 잔량"으로 남아 **전량 청산해도 먼지 포지션이 계속 남고**(pending 도 안 지워짐)
 * 대량 주문에서 청산 버튼을 아무리 눌러도 0 이 안 되는 상태가 된다. 상대오차 1e-12 는 double 정밀도
 * (2.2e-16)보다 넉넉하고 경제적으로는 무의미한 크기다. */
export const sizeEps = (size: number) => Math.max(1e-9, Math.abs(size) * 1e-12);

// OX/USDT 유동성 공급용 예약 봇 유저(schema.sql 에서 시딩) — 랭킹/통계에서 제외해야 함.
export const BOT_USER_IDS = ['bot-mm-1', 'bot-mm-2'] as const;

// 외부 시세 없는 가상 심볼(서버측 사본 — functions/ 는 src/symbols.ts 를 import 할 수 없어
// intervalSecFromCode 와 같은 이유로 값만 독립 보관). OXUSDT 는 레버리지 롱/숏도 다른 38종과
// 완전히 동일하게 order.ts 를 타지만, 체결가만 OKX/Coinbase 대신 봇이 만든 내부가격을 쓴다.
const VIRTUAL_SYMBOLS = ['OXUSDT', 'EWUSDT', 'GNUSDT', 'GOUSDT', 'CUBEUSDT', 'LOLUSDT'] as const;
export function isVirtualSymbol(s: string): boolean {
  return (VIRTUAL_SYMBOLS as readonly string[]).includes(s);
}

// ── 가상 코인 상장 예정(2026-11-20) ─────────────────────────────────────────────
// 목록엔 미리 보이고 이 시각이 되면 저절로 거래가 열린다(OKX 식 상장 카운트다운 — 클라 src/symbols.ts VIRTUAL_LISTINGS 와
// **같은 값**이어야 한다). 상장 전엔: 주문 접수 거부(order.ts), 봇·캔들·호가 조회는 아무것도 하지 않는다(spot.ts·state.ts·cron) —
// D1 쓰기·쿼리 0. 시각이 되면 첫 폴링(보는 사람이 있으면 1초 안)이나 다음 cron(1분 안)이 상장가에서 시장을 시작한다.
// 상장가는 D1 `spot_bot_state` 시작가 행(ref_price·anchor, last_run = 상장 시각)에 들어간다 — 여기의 price 는 표시·확인용.
// 여기 없는 가상 코인은 이미 상장된 것이다. 상장이 끝난 항목은 지워도 된다(지우면 그냥 "상장됨").
export const VIRTUAL_LISTINGS: Record<string, { at: number; price: number }> = {
  GNUSDT: { at: Date.parse('2026-11-20T13:00:00+09:00'), price: 10 },
  GOUSDT: { at: Date.parse('2026-11-20T14:00:00+09:00'), price: 361 },
  CUBEUSDT: { at: Date.parse('2027-01-01T15:33:00+09:00'), price: 0.333 },
  LOLUSDT: { at: Date.parse('2027-01-01T22:10:00+09:00'), price: 0.101 },
};
/** 지금 거래할 수 있는가 — 상장 예정이 없거나 그 시각이 지났으면 true. */
export function isListed(symbol: string, now = Date.now()): boolean {
  const l = VIRTUAL_LISTINGS[symbol];
  return !l || now >= l.at;
}
/** 상장 전 주문 거부 문구(한국 시간 표기). */
export function notListedMsg(symbol: string): string {
  const l = VIRTUAL_LISTINGS[symbol];
  const kst = l ? new Date(l.at + 9 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') : '';
  return `상장 전입니다 — ${kst} (한국 시간)에 거래가 열립니다`;
}

// ── 원화(KRW) 마켓 — 빗썸(2026-09-24) ─────────────────────────────────────────
// ⚠⚠ 원화 심볼은 **원화 지갑(`users.krw_balance`)** 으로 거래한다 — USDT 지갑(`users.balance`)과 완전히
// 분리된 크로스 담보다. 증거금·손익·수수료·강제청산이 전부 그 심볼의 결제통화 지갑 안에서만 일어나고
// (KRW 쪽이 파산해도 USDT 포지션은 안 건드린다), 두 지갑 사이는 `/api/convert` 로만 오간다.
// 그래서 **잔고 컬럼을 하드코딩하지 말고 항상 `balColOf(symbol)`** 로 고를 것 — `balance` 를 그대로 쓰면
// 원화 포지션의 증거금이 USDT 지갑에서 빠져나간다(단위가 1,400배 다른 돈이 섞인다).
// 목록은 화이트리스트다(빗썸 원화 마켓 480개를 다 열지 않는다). src/symbols.ts KRW_SYMBOLS 와 같은 값.
export const KRW_SYMBOLS = [
  'BTCKRW', 'ETHKRW', 'SOLKRW', 'FKRW',
  'MERLKRW', 'GHXKRW', 'BOBAKRW', 'MOVEKRW', 'HFTKRW', 'BMTKRW', 'WAXPKRW', 'BREVKRW', 'OSMOKRW', 'TAIKOKRW', 'ROAKRW',
  'AGIKRW', 'DEBITKRW', 'PUFFERKRW', 'MAYKRW',
] as const;
export type Quote = 'USDT' | 'KRW';
/** 결제통화. ⚠ 'FKRW' 처럼 기준통화가 한 글자인 심볼도 있어서 길이가 아니라 접미사로 가른다. */
export const quoteOf = (s: string): Quote => (s.endsWith('KRW') ? 'KRW' : 'USDT');
export const isKrwSymbol = (s: string): boolean => (KRW_SYMBOLS as readonly string[]).includes(s);
/** 그 통화의 잔고 컬럼 — SQL 에 끼워 넣는 값이라 **이 고정 매핑에서만** 나와야 한다(입력값 금지). */
export const balCol = (q: Quote): 'balance' | 'krw_balance' => (q === 'KRW' ? 'krw_balance' : 'balance');
export const balColOf = (symbol: string) => balCol(quoteOf(symbol));
/** 가격 맵에 실리는 환율 키 — 1 USDT 가 몇 원인지(빗썸 KRW-USDT 현재가). 거래 심볼이 아니다. */
export const USDT_KRW = 'USDTKRW';

// ── 가상 코인 호가 단위 = **유효숫자 4자리 고정** ─────────────────────────────
// ⚠ 예전엔 "소수 4자리 고정"(틱 0.0001)이었다. 그건 가격이 1 USDT 근처일 때만 말이 되는 규칙이라,
// 봇 가격이 0.002 대로 내려가면 유효숫자가 2자리뿐이라 호가가 뭉텅이로 움직이고(0.0024↔0.0025 =
// 4% 점프), 반대로 100 USDT 를 넘으면 의미 없는 자릿수(123.4567)가 붙었다. 지금은 실제 거래소처럼
// **가격 크기에 따라 틱이 10배씩 바뀐다**:
//   0.9234 → 0.0001 / 0.002434 → 0.000001 / 123.4 → 0.1
// 서버(봇 기준가·호가 사다리·체결가·유저 지정가/트리거가)와 클라 표시(src/format.ts 의 동일 구현)가
// 이 규칙을 공유한다 — ⚠ 한쪽만 고치면 "입력한 가격과 다르게 걸린다"가 된다.
export const VIRTUAL_SIG_DIGITS = 4;

/** 가격의 10 의 지수(유효숫자 반올림 후 기준). `toExponential` 로 뽑아 log10 의 경계 오차를 피한다
 *  — Math.log10(0.001) 은 -3.0000000000000004 라 floor 가 한 자리 어긋난다. */
function virtualExp(price: number): number {
  return Number(Math.abs(price).toExponential(VIRTUAL_SIG_DIGITS - 1).split('e')[1]);
}

/** 그 가격대의 최소 호가 단위(틱). 예: 0.9234→0.0001, 0.002434→0.000001, 123.4→0.1 */
export function virtualTick(price: number): number {
  const p = Math.abs(price);
  if (!(p > 0) || !isFinite(p)) return 1e-8;
  return Math.pow(10, virtualExp(p) - (VIRTUAL_SIG_DIGITS - 1));
}

/** 가격을 유효숫자 4자리로 스냅. 9.9996e-1 처럼 올림으로 자릿수가 넘어가는 경우도 `toExponential`
 *  이 알아서 1.000e+0 으로 처리하므로 틱이 어긋나지 않는다. */
export function roundVirtual(price: number): number {
  if (!isFinite(price) || price === 0) return 0;
  return Number(price.toExponential(VIRTUAL_SIG_DIGITS - 1));
}

/** 그 가격대의 소수 자릿수(표시용). 예: 0.9234→4, 0.002434→6, 123.4→1, 12340→0 */
export function virtualPrecision(price: number): number {
  const p = Math.abs(price);
  if (!(p > 0) || !isFinite(p)) return VIRTUAL_SIG_DIGITS;
  return Math.max(0, VIRTUAL_SIG_DIGITS - 1 - virtualExp(p));
}

// ⚠ 가상 코인 기준가의 절대 한계 — **시세 범위를 정하는 값이 아니라 0·Infinity 만 막는 안전장치**다.
// 예전엔 하한이 `0.0001` 이었는데(그 위 "소수 4자리 고정" 시절의 틱 최소값이 그대로 남은 것), 틱이
// 가격 비례가 된 뒤로는 그 자리에 있을 이유가 전혀 없었다 — 실제로 대량 매도로 가격이 내려가면
// **1e-4 에서 딱 멈춰** 아무리 팔아도 더 안 떨어졌다(제보). 실제 거래소의 저가 코인은 1e-8 대에서도
// 유효숫자 4자리로 정상 거래된다.
// 지금은 기준선(1)을 중심으로 **로그상 대칭**인 1e-12 ~ 1e12 이고, 이 범위 안에선 모든 로직이
// 이미 스케일 무관이다(호가 사다리·격자·자석은 전부 "틱 몇 개"·상대비율, `virtualTick` 은 4자리 유효숫자).
// ⚠ 하한을 더 내릴 땐 **표시 자릿수**를 같이 볼 것 — `virtualPrecision(1e-12)=15` 이고 `toLocaleString`
// 의 `maximumFractionDigits` 는 구형 엔진에서 20 이 상한이라, 1e-18 밑으로 내리면 화면이 터진다
// (`src/format.ts fmtPrice` 가 방어로 20 에서 자르지만 그 아래 자릿수는 어차피 표시되지 않는다).
// ⚠ 2026-09-23 부터 기준선(1)으로 되돌리는 힘(BOT_BASE_PULL)은 없다 — 가격은 로그 랜덤워크로 자유롭게 떠돌고
// (편향은 sim 로그드리프트 ≈ 0 으로 관리), 이 클램프는 수십 년에 한 번 닿을까 말까 한 순수 안전장치다.
export const VIRTUAL_PRICE_MIN = 1e-12;
export const VIRTUAL_PRICE_MAX = 1e12;

// 캔들 인터벌 코드 → 초 (src/symbols.ts INTERVAL_GROUPS 와 동일한 값을 함수 쪽에 독립 보관).
const INTERVAL_SEC: Record<string, number> = {
  '1s': 1,
  '1m': 60, '3m': 180, '5m': 300, '15m': 900, '30m': 1800,
  '1h': 3600, '2h': 7200, '4h': 14400, '6h': 21600, '8h': 28800, '12h': 43200,
  '1d': 86400, '3d': 259200, '1w': 604800, '1M': 2592000,
};
export function intervalSecFromCode(code: string): number {
  return INTERVAL_SEC[code] ?? 60;
}

// KST(UTC+9) 기준 오늘 날짜(YYYY-MM-DD) — 리필 일일 한도 판정에 사용.
// 차트(src/symbols.ts KST_OFFSET)와 동일한 오프셋 트릭: ms 를 더한 뒤 UTC 포맷으로 자르면 KST 날짜가 된다.
const KST_OFFSET_MS = 9 * 3600 * 1000;
export function todayKst(): string {
  return new Date(Date.now() + KST_OFFSET_MS).toISOString().slice(0, 10);
}
// ⚠⚠ 거래 심볼은 **화이트리스트**다(2026-10-01). 예전엔 USDT 페어를 형식(`/^[A-Z0-9]{2,20}USDT$/`)만 봤는데, 그러면
// 존재하지 않는 심볼로도 지정가·조건부를 걸 수 있었다(조건부는 증거금도 안 든다). 평가할 때마다 그 심볼의 시세를
// OKX → Coinbase → 바이낸스 순으로 **세 번씩 헛되이** 받으러 가므로, 열 개쯤 걸어두면 cron 한 번의 외부 요청·D1
// 쿼리 한도(50)를 혼자 다 써서 **접속 안 한 모든 유저의 강제청산·SL/TP 가 멈췄다**(감사). src/symbols.ts SYMBOLS 와
// 같은 목록이어야 한다 — 심볼을 늘릴 땐 두 곳 다(원화는 KRW_SYMBOLS 두 곳, 가상은 VIRTUAL_SYMBOLS).
// 원화 쪽도 화이트리스트라 `USDTKRW`(환율 키)가 거래 심볼로 들어오지 않는다.
const USDT_SYMBOLS = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT', 'DOGEUSDT', 'ADAUSDT', 'AVAXUSDT',
  'TRXUSDT', 'LINKUSDT', 'DOTUSDT', 'LTCUSDT', 'BCHUSDT', 'UNIUSDT', 'AAVEUSDT', 'NEARUSDT',
  'XLMUSDT', 'SUIUSDT', 'ARBUSDT', 'POLUSDT', 'HBARUSDT', 'INJUSDT', 'CRVUSDT', 'ENAUSDT',
  'WLDUSDT', 'TAOUSDT', 'PEPEUSDT', 'FETUSDT', 'ONDOUSDT', 'JTOUSDT', 'ZECUSDT', 'KAITOUSDT',
  'PUMPUSDT', 'XPLUSDT', 'GRAMUSDT', 'KITEUSDT', 'SENTUSDT', 'ALLOUSDT',
] as const;
export function isSymbol(s: unknown): s is string {
  return typeof s === 'string' && ((USDT_SYMBOLS as readonly string[]).includes(s) || isVirtualSymbol(s) || isKrwSymbol(s));
}

const COOKIE = 'ox64_sess';
const TOKEN_TTL = 60 * 60 * 24 * 30; // 30일
const enc = new TextEncoder();

// ── JSON 응답 헬퍼 ──────────────────────────────────────────────
export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}
export const bad = (msg: string, status = 400) => json({ error: msg }, status);

// 설정(바인딩/시크릿) 누락을 명확한 메시지로 노출 — 500 의 흔한 원인 진단용
export function missingEnv(env: Env): string | null {
  if (!env || !env.DB || typeof env.DB.prepare !== 'function')
    return 'D1 바인딩 "DB" 가 없습니다. 대시보드 → Settings → Functions → D1 bindings 추가 후 재배포하세요.';
  if (!env.SESSION_SECRET)
    return 'SESSION_SECRET 이 없습니다. 대시보드 → Settings → Variables and Secrets 추가 후 재배포하세요.';
  return null;
}
// 핸들러 예외를 500 + 메시지로 반환(opaque 500 방지)
export async function safe(handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler();
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'server error';
    return json({ error: `서버 오류: ${msg}` }, 500);
  }
}

// ── base64url / hex ────────────────────────────────────────────
function b64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (h: string) => new Uint8Array(h.match(/.{2}/g)!.map((x) => parseInt(x, 16)));
// WebCrypto 인자용 BufferSource 캐스팅(TS lib 의 ArrayBufferLike 마찰 회피, 런타임 무영향)
const bs = (u: Uint8Array): BufferSource => u as unknown as BufferSource;

// ── HMAC 서명 세션 토큰 (DB 세션 테이블 불필요) ──────────────────
async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', bs(enc.encode(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}
interface SessionPayload {
  uid: string;
  name: string;
  exp: number;
}
export async function signToken(payload: Omit<SessionPayload, 'exp'>, secret: string): Promise<string> {
  const full: SessionPayload = { ...payload, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL };
  const body = b64url(enc.encode(JSON.stringify(full)));
  const key = await hmacKey(secret);
  const sig = b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, bs(enc.encode(body)))));
  return `${body}.${sig}`;
}
async function verifyToken(token: string, secret: string): Promise<SessionPayload | null> {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  // ⚠ 깨진 쿠키(base64 가 아닌 서명 등)는 **예외가 아니라 "세션 없음"** 이다(2026-10-01) — 예전엔 디코딩 예외가 그대로 올라가
  // 모든 요청이 500 이 됐고, 클라는 500 을 일시 오류로 보고 로그인 화면으로 보내지 않아 계속 실패만 반복했다(401 이어야 다시 로그인).
  try {
    const key = await hmacKey(secret);
    const ok = await crypto.subtle.verify('HMAC', key, bs(fromB64url(sig)), bs(enc.encode(body)));
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(body))) as SessionPayload;
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

// ── 패스코드 해시 (PBKDF2-SHA256) ───────────────────────────────
async function pbkdf2(pass: string, salt: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', bs(enc.encode(pass)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: bs(salt), iterations: 100_000, hash: 'SHA-256' },
    key,
    256,
  );
  return new Uint8Array(bits);
}
export async function hashPasscode(pass: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${hex(salt)}$${hex(await pbkdf2(pass, salt))}`;
}
export async function verifyPasscode(pass: string, stored: string): Promise<boolean> {
  const [scheme, saltHex, hashHex] = stored.split('$');
  if (scheme !== 'pbkdf2' || !saltHex || !hashHex) return false;
  return hex(await pbkdf2(pass, fromHex(saltHex))) === hashHex;
}

// ── 세션 쿠키 ──────────────────────────────────────────────────
export function sessionCookie(token: string): string {
  return `${COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${TOKEN_TTL}`;
}
export function clearCookie(): string {
  return `${COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}
export async function getSession(request: Request, env: Env): Promise<SessionPayload | null> {
  const cookie = request.headers.get('cookie') ?? '';
  const m = cookie.match(new RegExp(`(?:^|; )${COOKIE}=([^;]+)`));
  if (!m) return null;
  return verifyToken(m[1], env.SESSION_SECRET);
}

// ── 서버측 시세 (체결가의 진실원본) ────────────────────────────
// ⚠ 바이낸스(api.binance.com·data-api.binance.vision)는 Cloudflare Worker egress IP 를
//   403 으로 차단한다(브라우저는 되지만 서버에선 안 됨). 그래서 서버 시세는
//   CF 에서 뚫리는 OKX → Coinbase → 바이낸스미러 순으로 폴백한다.
//   심볼은 USDT 페어(BTCUSDT 등). OKX=BTC-USDT, Coinbase=BTC-USD(≈USDT).
const HDR = { accept: 'application/json', 'user-agent': 'ox64/1.0' };
const base = (symbol: string) => symbol.replace(/USDT$/, '');

// 외부 시세 소스가 느리거나 멈추면 주문/상태 응답 전체가 그만큼 지연된다(롱/숏 버튼 체감 지연의
// 주원인). 각 요청에 짧은 타임아웃을 걸어, 한 소스가 늦으면 즉시 다음 폴백으로 넘어가게 한다.
async function timedFetch(url: string, ms = 2500): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { headers: HDR, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function fromOkx(symbol: string): Promise<number> {
  const r = await timedFetch(`https://www.okx.com/api/v5/market/ticker?instId=${base(symbol)}-USDT`);
  if (!r.ok) throw new Error(`okx ${r.status}`);
  const d = (await r.json()) as { data?: { last: string }[] };
  return Number(d.data?.[0]?.last);
}
async function fromCoinbase(symbol: string): Promise<number> {
  const r = await timedFetch(`https://api.exchange.coinbase.com/products/${base(symbol)}-USD/ticker`);
  if (!r.ok) throw new Error(`coinbase ${r.status}`);
  const d = (await r.json()) as { price?: string };
  return Number(d.price);
}
async function fromBinanceMirror(symbol: string): Promise<number> {
  const r = await timedFetch(`https://data-api.binance.vision/api/v3/ticker/price?symbol=${symbol}`);
  if (!r.ok) throw new Error(`binance ${r.status}`);
  const d = (await r.json()) as { price: string };
  return Number(d.price);
}

// ── 빗썸(원화 마켓) ──
// ⚠ 한 요청에 여러 마켓을 묶는다(`/v1/ticker?markets=A,B,…`, 실측 300개까지) — 원화 심볼이 몇 개든 환율까지
// **외부 호출 1회**다(무료 플랜 invocation당 subrequest 50, §6). 실제 코인(OKX)은 심볼마다 1회라 대조적이다.
// Cloudflare egress 에서 200 확인(2026-09-24, 바이낸스와 달리 차단 없음), 응답 250~400ms 로 OKX 보다 느리다.
// 예비 소스는 없다 — 빗썸이 멈추면 원화 심볼은 가격이 비고, 그동안 원화 지갑의 강제청산 판정은 건너뛴다.
export const bithumbMarket = (s: string) => `KRW-${s.slice(0, -3)}`; // 'BTCKRW' → 'KRW-BTC', 'USDTKRW' → 'KRW-USDT'
let lastUsdtKrw: number | null = null; // 이 isolate 가 마지막으로 본 환율(§ toUsdtValue)
// ⚠⚠ **빗썸(과 업비트)은 Cloudflare 홍콩(HKG) 엣지에서 자주 멈춘다**(2026-09-24 운영 실측). 한국발 요청이 무료 플랜에서
// HKG 로 가는 일이 있는데, 거기선 요청의 30~70% 가 2.5초 무응답이고 나쁜 구간엔 몰려서 다 멈춘다(도쿄 NRT 는 전부 ~100ms).
// 헤더(UA·Origin)·엔드포인트(v1·구 API)를 바꿔도 같았다. 단발 요청이면 환전·원화 주문이 "환율/시세 조회 실패"로 자주
// 떨어졌다(제보). 대응 셋: ① 시차를 두고 **최대 4번** 띄워 먼저 성공한 걸 쓴다(첫 요청이 0.4초 안에 오면 나머지는 안 나가서
// 평소 외부 호출은 1회 그대로, 최악 4회) ② 환율은 **업비트 KRW-USDT 와 경주**/폴백(다른 거래소지만 환율은 몇 원 차이)
// ③ 전부 실패하면 이 isolate 가 최근에 받은 값(§ BITHUMB_STALE_MS / RATE_STALE_MS).
const BITHUMB_STAGGER_MS = [0, 400, 1000, 1800];
const UPBIT_STAGGER_MS = [0, 600];
const ATTEMPT_MS = 2500;
async function hedgedJson(url: string, stagger: number[]): Promise<unknown> {
  let settled = false;
  const ctrls: AbortController[] = [];
  const attempt = (delay: number) =>
    new Promise<unknown>((resolve, reject) => {
      setTimeout(async () => {
        if (settled) return reject(new Error('cancelled')); // 앞 요청이 이미 성공 — 외부 호출을 만들지 않는다
        const c = new AbortController();
        ctrls.push(c);
        const t = setTimeout(() => c.abort(), ATTEMPT_MS);
        try {
          const r = await fetch(url, { headers: HDR, signal: c.signal });
          if (!r.ok) throw new Error(`status ${r.status}`);
          resolve(await r.json());
        } catch (e) {
          reject(e);
        } finally {
          clearTimeout(t);
        }
      }, delay);
    });
  try {
    return await Promise.any(stagger.map(attempt));
  } catch {
    throw new Error('timeout');
  } finally {
    settled = true;
    for (const c of ctrls) c.abort(); // 아직 매달린 요청 정리
  }
}
/** 업비트 USDT/KRW — 환율 전용 예비 소스(빗썸과 경로가 달라 동시에 멈출 확률이 낮다). */
async function upbitUsdtKrw(): Promise<number> {
  const arr = (await hedgedJson('https://api.upbit.com/v1/ticker?markets=KRW-USDT', UPBIT_STAGGER_MS)) as { trade_price: number }[];
  const p = Number(arr?.[0]?.trade_price);
  if (!(p > 0) || !isFinite(p)) throw new Error('upbit rate');
  return p;
}
// 전부 실패했을 때 쓸 수 있는 "최근 값"의 나이 한도 — 거래 시세는 짧게(체결가가 낡으면 안 된다), 환율은 길게
// (분 단위로 거의 안 움직이고 환전·랭킹 환산에만 쓴다).
const BITHUMB_STALE_MS = 5_000;
const RATE_STALE_MS = 5 * 60_000;
const bithumbCache = new Map<string, { p: number; at: number }>();
const remember = (s: string, p: number) => bithumbCache.set(s, { p, at: Date.now() });
async function bithumbTickers(syms: string[]): Promise<Record<string, number>> {
  const arr = (await hedgedJson(`https://api.bithumb.com/v1/ticker?markets=${syms.map(bithumbMarket).join(',')}`, BITHUMB_STAGGER_MS)) as {
    market: string;
    trade_price: number;
  }[];
  const byMarket = new Map(arr.map((x) => [x.market, Number(x.trade_price)]));
  const out: Record<string, number> = {};
  for (const s of syms) {
    const p = byMarket.get(bithumbMarket(s));
    if (p && isFinite(p) && p > 0) {
      out[s] = p;
      remember(s, p);
    }
  }
  return out;
}
async function fromBithumb(symbols: string[]): Promise<Record<string, number>> {
  const trade = [...new Set(symbols)].filter((s) => s !== USDT_KRW);
  const out: Record<string, number> = {};
  if (trade.length === 0) {
    // 환율만 필요(환전·랭킹·리필) — 빗썸과 업비트를 **동시에** 띄워 먼저 온 쪽을 쓴다.
    try {
      out[USDT_KRW] = await Promise.any([
        bithumbTickers([USDT_KRW]).then((m) => m[USDT_KRW] ?? Promise.reject(new Error('no rate'))),
        upbitUsdtKrw(),
      ]);
      remember(USDT_KRW, out[USDT_KRW]);
    } catch {
      /* 아래 최근 값으로 */
    }
  } else {
    try {
      Object.assign(out, await bithumbTickers([...trade, USDT_KRW])); // 환율은 같은 요청에 실려 공짜
    } catch {
      /* 아래 최근 값·업비트 환율로 */
    }
  }
  const now = Date.now();
  for (const s of [...trade, USDT_KRW]) {
    if (out[s] != null) continue;
    const c = bithumbCache.get(s);
    if (c && now - c.at <= (s === USDT_KRW ? RATE_STALE_MS : BITHUMB_STALE_MS)) out[s] = c.p;
  }
  if (out[USDT_KRW] == null && trade.length > 0) {
    try {
      out[USDT_KRW] = await upbitUsdtKrw();
      remember(USDT_KRW, out[USDT_KRW]);
    } catch {
      /* 환율 없음 — 호출자가 처리 */
    }
  }
  if (Object.keys(out).length === 0) throw new Error('bithumb timeout'); // 쓸 수 있는 값이 하나도 없다
  if (out[USDT_KRW]) lastUsdtKrw = out[USDT_KRW];
  return out;
}
/** 이 isolate 가 마지막으로 받은 환율(없으면 null). 원화 체결은 **같은 요청 안에서** 반드시 빗썸 시세를
 * 먼저 받으므로(체결가가 곧 빗썸 시세) 체결 부기 시점엔 항상 채워져 있다. */
export const krwPerUsdt = (): number | null => lastUsdtKrw;
// 환율을 한 번도 못 받은 isolate 의 최후 폴백 — VIP 거래대금·수수료 수익 **집계**에만 쓰인다(잔고와 무관).
const KRW_PER_USDT_FALLBACK = 1400;
/** 금액을 USDT 환산(원화 심볼이면 ÷환율). VIP 거래대금·수수료 수익은 USDT 로 한 줄에 쌓는다. */
export function toUsdtValue(symbol: string, amount: number): number {
  return quoteOf(symbol) === 'KRW' ? amount / (lastUsdtKrw ?? KRW_PER_USDT_FALLBACK) : amount;
}

// OX/USDT 는 외부 거래소에 없으므로 봇(runMarketMaker, functions/api/spot.ts)이 랜덤워크로
// 유지하는 내부 기준가를 그대로 체결가로 쓴다. D1 읽기라 외부 HTTP 처럼 실패할 일이 거의 없다.
async function getVirtualPrice(env: Env, pair: string): Promise<number> {
  const state = await env.DB.prepare('SELECT ref_price FROM spot_bot_state WHERE id = ?')
    .bind(pair)
    .first<{ ref_price: number }>();
  if (state?.ref_price) return state.ref_price;
  const lastTrade = await env.DB.prepare('SELECT price FROM spot_trades WHERE pair = ? ORDER BY created_at DESC LIMIT 1')
    .bind(pair)
    .first<{ price: number }>();
  return lastTrade?.price ?? 1;
}

export async function fetchPrice(env: Env, symbol: string): Promise<number> {
  if (isVirtualSymbol(symbol)) return getVirtualPrice(env, symbol);
  if (quoteOf(symbol) === 'KRW') {
    let p: number | undefined;
    try {
      p = (await fromBithumb([symbol]))[symbol];
    } catch (e) {
      throw new Error(`시세 조회 실패 (${e instanceof Error ? e.message : 'bithumb'})`);
    }
    if (!p) throw new Error('시세 조회 실패 (bithumb)');
    return p;
  }
  let last = '';
  for (const src of [fromOkx, fromCoinbase, fromBinanceMirror]) {
    try {
      const p = await src(symbol);
      if (p && isFinite(p)) return p;
      last = 'invalid price';
    } catch (e) {
      last = e instanceof Error ? e.message : 'error';
    }
  }
  throw new Error(`시세 조회 실패 (${last})`);
}
// ── 실제 코인 호가창(시장가 체결의 물량 한도, 2026-10-02) ─────────────────────────────────────────
// ⚠⚠ 실제 코인 시장가는 **서버가 받은 호가창을 앞에서부터 먹으며** 체결한다 — 있는 물량만, 단계별 실제 가격에. 예전엔 시세 한 값에
// 수량 제한 없이 전량 체결해서 1e20 BTC 시장가가 슬리피지 0 으로 즉시 들어갔다(제보 "호가 물량 상관없이 아무리 큰 값도 바로 체결").
// 소스는 시세와 같은 거래소다: USDT = OKX 400단계(BTC 한쪽 ~75개·$6M, 알트 수천만 개 — 2026-10-02 실측), 원화 = 빗썸 30단계.
// OKX 가 실패하면 Coinbase 최우선 1단계만(전체 호가는 BTC 가 1MB 라 CPU 10ms 를 파싱에 태운다 — 보수적으로 덜 체결되는 쪽).
// mark(현재가·PnL·SL/TP 검증)는 여전히 fetchPrice 다 — 호가창은 **체결 물량과 체결가**에만 쓴다.
/** [가격, 수량] — asks 는 가격 오름차순, bids 는 내림차순(먹는 순서). */
export type BookLevels = [number, number][];
export interface ExtBook {
  asks: BookLevels;
  bids: BookLevels;
}
const OKX_BOOK_DEPTH = 400; // OKX books 엔드포인트 상한
function cleanLevels(raw: unknown, asc: boolean): BookLevels {
  const out: BookLevels = [];
  if (Array.isArray(raw)) {
    for (const l of raw) {
      const p = Number((l as unknown[])?.[0]);
      const q = Number((l as unknown[])?.[1]);
      if (p > 0 && q > 0 && isFinite(p) && isFinite(q)) out.push([p, q]);
    }
  }
  return out.sort((a, b) => (asc ? a[0] - b[0] : b[0] - a[0]));
}
async function okxBook(symbol: string): Promise<ExtBook> {
  const r = await timedFetch(`https://www.okx.com/api/v5/market/books?instId=${base(symbol)}-USDT&sz=${OKX_BOOK_DEPTH}`);
  if (!r.ok) throw new Error(`okx book ${r.status}`);
  const d = (await r.json()) as { data?: { asks: unknown; bids: unknown }[] };
  return { asks: cleanLevels(d.data?.[0]?.asks, true), bids: cleanLevels(d.data?.[0]?.bids, false) };
}
async function coinbaseTop(symbol: string): Promise<ExtBook> {
  const r = await timedFetch(`https://api.exchange.coinbase.com/products/${base(symbol)}-USD/book?level=1`);
  if (!r.ok) throw new Error(`coinbase book ${r.status}`);
  const d = (await r.json()) as { asks?: unknown; bids?: unknown };
  return { asks: cleanLevels(d.asks, true), bids: cleanLevels(d.bids, false) };
}
async function bithumbBook(symbol: string): Promise<ExtBook> {
  const arr = (await hedgedJson(`https://api.bithumb.com/v1/orderbook?markets=${bithumbMarket(symbol)}`, BITHUMB_STAGGER_MS)) as {
    orderbook_units?: { ask_price: number; bid_price: number; ask_size: number; bid_size: number }[];
  }[];
  const units = arr?.[0]?.orderbook_units ?? [];
  return {
    asks: cleanLevels(units.map((u) => [u.ask_price, u.ask_size]), true),
    bids: cleanLevels(units.map((u) => [u.bid_price, u.bid_size]), false),
  };
}
/** 실제 코인 호가창 — 못 받으면 throw(호출부는 "체결하지 않음"으로 처리한다. 물량을 모르면 무한으로 치지 않는다). */
export async function fetchBook(symbol: string): Promise<ExtBook> {
  if (isVirtualSymbol(symbol)) throw new Error('virtual symbol has its own book');
  if (quoteOf(symbol) === 'KRW') return bithumbBook(symbol);
  let last = '';
  for (const src of [okxBook, coinbaseTop]) {
    try {
      const b = await src(symbol);
      if (b.asks.length && b.bids.length) return b;
      last = 'empty book';
    } catch (e) {
      last = e instanceof Error ? e.message : 'error';
    }
  }
  throw new Error(`호가 조회 실패 (${last})`);
}
/** 시장가로 먹을 쪽 — 사면(롱 진입·숏 청산) 매도호가, 팔면(숏 진입·롱 청산) 매수호가. */
export const takeSideOf = (book: ExtBook, buy: boolean): BookLevels => (buy ? book.asks : book.bids);
export interface BookWalk {
  filled: number;
  cost: number; // Σ 가격 × 수량(명목금액)
  /** 돈(budget)이 호가보다 먼저 끝났나 — 못 채운 이유 구분용 */
  budgetCut: boolean;
}
/** 호가를 앞에서부터 size 만큼 먹는다(순수 계산). `perUnit(price)` 와 `budget` 을 주면 그 돈 안에서만(증거금+수수료) —
 * 감당 못 하는 단계에서 잘라 멈춘다. 호가가 먼저 끝나면 거기서 멈춘다(잔량은 호출부가 버리거나 남긴다). */
export function walkBook(levels: BookLevels, size: number, budget = Infinity, perUnit?: (price: number) => number): BookWalk {
  let filled = 0;
  let cost = 0;
  let spent = 0;
  let budgetCut = false;
  for (const [price, qty] of levels) {
    const want = size - filled;
    if (want <= sizeEps(size)) break;
    let take = Math.min(want, qty);
    if (perUnit) {
      const u = perUnit(price);
      if (spent + take * u > budget) {
        budgetCut = true;
        take = Math.max(0, (budget - spent) / u);
      }
      spent += take * u;
    }
    if (take > 0) {
      filled += take;
      cost += price * take;
    }
    if (budgetCut) break;
  }
  return { filled, cost, budgetCut };
}

export async function fetchPrices(env: Env, symbols: string[], seed?: Record<string, number>): Promise<Record<string, number>> {
  // ⚠ `seed` = 이 요청이 **이미 손에 쥔** 가격(§ spot.ts TickCtx). 통합 폴링에선 봇 틱이 방금 커밋한
  // OX 기준가가 그것이라, 다시 읽으면 같은 행을 한 번 더 읽는 것뿐이다.
  const out: Record<string, number> = { ...seed };
  const uniq = [...new Set(symbols)].filter((s) => out[s] == null);
  // 원화 심볼(+환율 키)은 빗썸 **한 요청**으로 묶고, 나머지는 예전처럼 심볼마다 병렬로.
  const krw = uniq.filter((s) => quoteOf(s) === 'KRW');
  const rest = uniq.filter((s) => quoteOf(s) !== 'KRW');
  await Promise.all([
    krw.length
      ? fromBithumb(krw)
          .then((m) => Object.assign(out, m))
          .catch(() => {
            /* 빗썸 실패 — 원화 심볼만 스킵 */
          })
      : null,
    ...rest.map(async (s) => {
      try {
        out[s] = await fetchPrice(env, s);
      } catch {
        /* 그 심볼만 스킵 */
      }
    }),
  ]);
  return out;
}

/** 크로스 마진 가용 증거금 계산용 — 그 통화 지갑의 전 포지션 미실현손익 합.
 * 신규 주문 가용 = 여유잔고 + 이 값 (= 평가자산 − 사용중 증거금). 이익 중이면 그 미실현이익까지 새
 * 주문 증거금으로 쓸 수 있고(=크로스), 손실 중이면 가용이 줄어든다. 아이솔레이티드였다면 이 항이 없다.
 * ⚠ 그 지갑에 **시세를 못 받은 포지션이 하나라도 있으면 NaN** 이다(2026-10-01). 예전엔 그 포지션을 0 으로 쳐서, 시세
 * 소스가 멈춘 동안 모르는 손실을 무시하고 새 주문이 크로스 가드를 통과했다. 호출자는 `isFinite` 가 아니면 새 위험을
 * 받지 말 것(`/api/convert` 는 이미 그렇게 한다). */
export async function unrealizedTotal(env: Env, uid: string, marks: Record<string, number>, quote: Quote): Promise<number> {
  return unrealizedOf(await userPositions(env, uid), marks, quote);
}
/** 이 유저의 전 포지션(전 심볼·양방향). unrealizedTotal 과 같은 한 쿼리 — 행이 더 필요한 호출부가 직접 쓴다. */
export async function userPositions(env: Env, uid: string): Promise<PositionRow[]> {
  return (await env.DB.prepare('SELECT * FROM positions WHERE user_id = ?').bind(uid).all<PositionRow>()).results;
}
/** 순수 계산판 — 시세 모르는 포지션이 있으면 NaN(§ unrealizedTotal). */
export function unrealizedOf(positions: PositionRow[], marks: Record<string, number>, quote: Quote): number {
  let u = 0;
  for (const p of positions) {
    // ⚠ 지갑별 크로스 — 다른 통화 포지션의 손익은 이 지갑의 담보가 아니다(단위부터 다르다).
    if (quoteOf(p.symbol) !== quote) continue;
    const mark = marks[p.symbol];
    if (mark == null) return NaN;
    u += (mark - p.entry_price) * p.size * (p.side === 'long' ? 1 : -1);
  }
  return u;
}
export const NO_MARK_MSG = '시세를 받지 못한 포지션이 있어 증거금을 계산할 수 없습니다. 잠시 후 다시 시도해 주세요';

// ── 가드 문장 — batch 를 **조건부로** 만든다(2026-10-01) ─────────────────────────────────────
// ⚠⚠ D1 batch 는 트랜잭션이지만 0행 UPDATE/DELETE 를 실패로 보지 않는다(§4). 그래서 지금까지는 "잔고 차감·선점을 **단독으로
// 먼저** 돌려 changes 를 보고, 그 뒤에 나머지 batch" 로 피해 왔는데, 두 번째 batch 가 던지면(요청당 쿼리 50 초과·D1 오류)
// 첫 단계만 커밋된 채 남는다 — 증거금만 빠지고 포지션이 없거나, 포지션만 지워지고 환급이 없는 상태(§6 이 경고하던 그 사고).
// 되돌리기(refund/undo)를 시도해도 같은 한도에 걸려 같이 실패한다.
// 그래서 가드를 **batch 안에** 넣는다: 조건부 문장 바로 뒤에 "방금 문장이 정확히 n 행을 바꿨나"를 묻는 SELECT 를 두고, 아니면
// 일부러 SQL 오류(malformed JSON)를 낸다 → D1 이 batch **전체를 롤백**한다. 차감·선점·정산이 한 트랜잭션이 되므로
// 중간에 무엇이 실패하든 "전부 아니면 전무"다. (운영·로컬 D1 둘 다 확인: `changes()` 는 같은 batch 의 직전 문장 값.)
// ⚠ 가드 바로 앞 문장은 반드시 그 조건부 UPDATE/DELETE 여야 한다 — 사이에 다른 쓰기가 끼면 그 문장의 행 수를 보게 된다.
const GUARD_SQL = "SELECT json(CASE WHEN changes() = ? THEN '1' ELSE 'ox64-guard' END)";
/** 바로 앞 문장이 정확히 `n` 행을 바꾸지 않았으면 batch 전체를 되돌리는 문장. */
export function guardStmt(env: Env, n = 1): D1PreparedStatement {
  return env.DB.prepare(GUARD_SQL).bind(n);
}
/** 가드가 batch 를 되돌린 오류인가(그 밖의 D1 오류와 구분). */
export function isGuardAbort(e: unknown): boolean {
  return /malformed JSON/i.test(e instanceof Error ? e.message : String(e));
}
/** 가드가 든 batch 실행 — 가드에 걸려 되돌려졌으면 false(아무것도 안 바뀜), 다른 오류는 그대로 던진다(역시 아무것도 안 바뀜). */
export async function guardedBatch(env: Env, stmts: D1PreparedStatement[]): Promise<boolean> {
  return (await guardedBatchResults(env, stmts)) !== null;
}
/** guardedBatch 와 같고 결과를 돌려준다(가드에 걸렸으면 null) — 끝에 얹은 읽기(§ stateReadStmts)의 결과가 필요할 때. */
export async function guardedBatchResults(env: Env, stmts: D1PreparedStatement[]): Promise<D1Result[] | null> {
  try {
    return await env.DB.batch(stmts);
  } catch (e) {
    if (isGuardAbort(e)) return null;
    throw e;
  }
}

// ── 포지션 쓰기 — **읽어 둔 값으로 덮어쓰지 않는다**(2026-10-01, 돈이 생기던 경합 수정) ─────────────
// ⚠⚠ 같은 포지션을 동시에 만지는 요청은 흔하다: 화면 폴링(2.5초)과 cron 이 같은 유저를 평가하고, 탭이 둘일 수 있고,
// 누구나 요청을 병렬로 보낼 수 있다. 예전 코드는 포지션을 읽은 뒤 (a)새 평단·수량·증거금을 **절대값으로** 써 넣고
// (b)청산 환급을 삭제가 실제로 지웠는지 확인하지 않고 같은 batch 에 넣었다. 그래서 동시 청산 20번 = 환급 20번,
// 동시 물타기 = 증거금은 두 번·수량은 한 번, 청산과 물타기가 겹치면 환급받은 수량이 되살아났다(감사 다섯 군데에서 지적).
// 규칙은 둘이다:
//   ① 늘리기는 `positionAddStmts` — SQL 이 **상대값**으로 합치고 없을 때만 새로 연다(한 트랜잭션).
//   ② 줄이기·지우기는 `positionClaimStmt`(읽은 값 그대로일 때만 바뀌는 선점) + 가드 + 정산을 **한 batch** 로(`claimThenSettle`).

/** 체결분을 같은 심볼·방향 포지션에 **합치거나**(물타기) 없으면 **새로 연다** — 문장 3개(합치기·새로 열기·원웨이 가드), 읽어 둔 포지션에 기대지 않는다.
 * ① 가장 오래된 같은 방향 포지션에 상대값으로 합친다(SET 의 우변은 전부 갱신 전 값이라 평단 계산이 정확하다).
 * ② 그런 포지션이 없을 때만 새 행을 넣는다. 둘은 같은 batch(=트랜잭션) 안에서 차례로 돌아 다른 요청이 끼지 못한다.
 * 합칠 때 레버리지는 기존 행 값이 그대로 남는다(호출자는 증거금을 그 레버리지로 계산해 넘긴다 — 차감한 금액 그대로).
 * SL/TP 는 새로 준 값이 있을 때만 바꾼다. ⚠ 같은 방향 포지션이 이미 둘인 옛 데이터도 한 행(가장 오래된 것)에만 합친다. */
export function positionAddStmts(
  env: Env,
  a: {
    uid: string;
    symbol: string;
    side: string;
    price: number;
    size: number;
    leverage: number;
    margin: number;
    stopLoss: number | null;
    takeProfit: number | null;
    now: number;
  },
): D1PreparedStatement[] {
  return [
    env.DB.prepare(
      `UPDATE positions SET entry_price = (entry_price * size + ? * ?) / (size + ?), size = size + ?, margin = margin + ?,
         stop_loss = COALESCE(?, stop_loss), take_profit = COALESCE(?, take_profit)
       WHERE id = (SELECT id FROM positions WHERE user_id = ? AND symbol = ? AND side = ? ORDER BY opened_at LIMIT 1)`,
    ).bind(a.price, a.size, a.size, a.size, a.margin, a.stopLoss, a.takeProfit, a.uid, a.symbol, a.side),
    env.DB.prepare(
      `INSERT INTO positions (id, user_id, symbol, side, entry_price, size, leverage, margin, opened_at, stop_loss, take_profit)
       SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM positions WHERE user_id = ? AND symbol = ? AND side = ?)`,
    ).bind(
      crypto.randomUUID(),
      a.uid,
      a.symbol,
      a.side,
      a.price,
      a.size,
      a.leverage,
      a.margin,
      a.now,
      a.stopLoss,
      a.takeProfit,
      a.uid,
      a.symbol,
      a.side,
    ),
    // ⚠⚠ 원웨이 가드(2026-11-02) — 이 batch 가 끝날 때 **반대 방향 포지션이 남아 있으면 통째로 되돌린다**. 넷팅은 읽은 포지션으로
    // 계획하므로, 무포지션에서 롱·숏을 정확히 동시에 보내면(두 탭·연타) 둘 다 "반대 없음"으로 읽고 각자 열어 헷지가 생길 수 있었다.
    // 반대 포지션을 다 닫는 넷팅(DELETE)은 이 문장보다 앞에 있으므로 통과한다. 되돌려진 쪽은 다시 내면 넷팅된다.
    // 호출부는 전부 guardedBatch/claimThenSettle 로 실행한다(가드 중단 = false).
    env.DB.prepare(
      "SELECT json(CASE WHEN EXISTS (SELECT 1 FROM positions WHERE user_id = ? AND symbol = ? AND side != ?) THEN 'ox64-guard' ELSE '1' END)",
    ).bind(a.uid, a.symbol, a.side),
  ];
}

/** 청산 한 건이 포지션에서 빼는 양. `full` 이면 행을 지우고 잠긴 증거금 전액을 돌려준다(반올림 손실 없이). */
export interface PositionCut {
  size: number;
  margin: number;
  full: boolean;
}
/** 포지션을 줄이거나 지우는 **선점** — 읽어 둔 수량·증거금이 그대로일 때만 바뀐다(compare-and-swap).
 * ⚠ 값 비교가 정확한 이유: D1 은 REAL 을 왕복 가능한 최단 표기로 돌려주고 같은 double 을 그대로 바인딩하므로 같다. */
export function positionClaimStmt(env: Env, uid: string, pos: PositionRow, cut: PositionCut): D1PreparedStatement {
  return cut.full
    ? env.DB.prepare('DELETE FROM positions WHERE id = ? AND user_id = ? AND size = ? AND margin = ?').bind(pos.id, uid, pos.size, pos.margin)
    : env.DB.prepare('UPDATE positions SET size = size - ?, margin = margin - ? WHERE id = ? AND user_id = ? AND size = ? AND margin = ?').bind(
        cut.size,
        cut.margin,
        pos.id,
        uid,
        pos.size,
        pos.margin,
      );
}

/** 대기 주문을 **읽은 그대로일 때만** 지우는 선점(체결·청산 직전) — 그 사이 체결·수정·취소됐으면 0행이다. */
export function pendingClaimStmt(env: Env, p: PendingRow): D1PreparedStatement {
  return env.DB.prepare('DELETE FROM pending_orders WHERE id = ? AND user_id = ? AND size = ? AND margin = ? AND limit_price = ?').bind(
    p.id,
    p.user_id,
    p.size,
    p.margin,
    p.limit_price,
  );
}

/** 선점(들) + 정산을 **한 batch** 로 — 선점마다 가드를 붙여, 하나라도 빗나가면(다른 요청이 먼저 바꿨으면) 전부 되돌리고 false.
 * 정산 중 오류도 batch 전체가 롤백되므로 "선점만 되고 정산은 안 된" 상태가 생기지 않는다(§ 가드 문장). */
export function claimThenSettle(env: Env, claims: D1PreparedStatement[], settle: D1PreparedStatement[]): Promise<boolean> {
  return guardedBatch(env, [...claims.flatMap((c) => [c, guardStmt(env)]), ...settle]);
}

// ── 원웨이 모드(2026-11-02) ─────────────────────────────────────────────────────────────────────
// ⚠⚠ 한 심볼엔 **한 방향 포지션만** 둔다. 예전엔 롱을 들고 숏을 누르면 숏 포지션이 따로 열려(헷지 모드) 롱·숏이 같이 쌓였다.
// 지금은 모든 진입 체결(시장가·지정가·조건부, 가상·실제 — 5개 함수)이 **반대 포지션을 먼저 줄이고**, 다 닫은 뒤 남는 수량만
// 새 방향으로 연다(거래소들의 원웨이 모드). 줄이는 몫은 환급이라 증거금이 들지 않는다 — 증거금 판정·감당 클램프는 **여는 몫에만**.
// 줄이기는 청산과 똑같이 선점(positionClaimStmt) + 가드로 하고 주문내역엔 kind='close'(실현손익 포함)로 남긴다.
// 반대 포지션을 다 닫았을 때 여는 몫의 크로스 가용 = 지금 가용 + 돌려받는 증거금 + (실현손익 − 그 몫의 mark 미실현) − 청산 수수료.
// 옛 데이터(롱·숏이 둘 다 열린 계정)도 그대로 돈다 — 새 주문이 반대쪽부터 줄이고 남는 건 같은 쪽에 합친다(positionAddStmts).
// ⚠ 새 진입 경로를 만들면 반드시 이 넷팅을 거칠 것 — 안 거치면 그 경로로만 헷지 포지션이 다시 생긴다.

/** 이 심볼의 포지션(양방향, 오래된 순) — 반대 포지션과 같은 방향 레버리지를 **한 쿼리로** 본다. */
export async function heldPositions(env: Env, uid: string, symbol: string): Promise<PositionRow[]> {
  return (
    await env.DB.prepare('SELECT * FROM positions WHERE user_id = ? AND symbol = ? ORDER BY opened_at').bind(uid, symbol).all<PositionRow>()
  ).results;
}
/** 반대 포지션(줄일 대상)과 같은 방향 포지션(합칠 대상, 레버리지 고정) — 각각 가장 오래된 것. */
export function splitHeld(held: PositionRow[], side: string): { opp: PositionRow | null; same: PositionRow | null } {
  return { opp: held.find((p) => p.side !== side) ?? null, same: held.find((p) => p.side === side) ?? null };
}

/** 반대 포지션 줄이기 한 건 — 체결 수량·명목금액에서 잘라낼 몫과 실현손익을 낸다(전량이면 잠긴 증거금 전액). */
export interface NetCut {
  pos: PositionRow;
  cut: PositionCut;
  pnl: number;
  price: number; // 가중평균 체결가
}
export function netCutOf(pos: PositionRow, filled: number, cost: number): NetCut {
  const full = filled >= pos.size - sizeEps(pos.size);
  const size = full ? pos.size : filled;
  const price = cost / filled;
  return {
    pos,
    cut: { size, margin: full ? pos.margin : (pos.margin * size) / pos.size, full },
    pnl: (price - pos.entry_price) * size * (pos.side === 'long' ? 1 : -1),
    price,
  };
}
/** 줄인 몫의 mark 기준 미실현손익 — 크로스 가용(잔고 + 미실현)에서 빼야 한다(실현돼 잔고로 들어가므로 두 번 세지 않게). */
export const netCutUpnl = (n: NetCut, mark: number): number => (mark - n.pos.entry_price) * n.cut.size * (n.pos.side === 'long' ? 1 : -1);

/** 주문내역 한 줄. */
export function orderRowStmt(
  env: Env,
  uid: string,
  symbol: string,
  side: string,
  price: number,
  size: number,
  leverage: number,
  kind: string,
  pnl: number | null,
  now: number,
): D1PreparedStatement {
  return env.DB.prepare(
    'INSERT INTO orders (id, user_id, symbol, side, price, size, leverage, kind, pnl, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  ).bind(crypto.randomUUID(), uid, symbol, side, price, size, leverage, kind, pnl, now);
}

/** 호가 앞에서부터 qty 만큼 먹은 **뒤의** 호가(순수 계산) — 반대 포지션을 닫은 뒤 여는 몫은 그 다음 단계부터 먹는다. */
export function dropLevels(levels: BookLevels, qty: number): BookLevels {
  const out: BookLevels = [];
  let left = qty;
  for (const [price, q] of levels) {
    if (left > 0) {
      if (q <= left) {
        left -= q;
        continue;
      }
      out.push([price, q - left]);
      left = 0;
      continue;
    }
    out.push([price, q]);
  }
  return out;
}

/** 실제 코인 시장가 진입(원웨이 넷팅 포함)의 계획 — 순수 계산이고 실행할 문장을 돌려준다(D1 읽기 없음).
 * order.ts `open` 과 조건부 체결(§ _trading settleConditionalOrder)이 **이 함수 하나**를 쓴다.
 * 문장 순서: [반대 포지션 선점 + 가드] → [잔고(여는 몫이 있으면 크로스 가드 + 가드)] → 부기·포지션·주문내역.
 * 호출부가 뒤에 자기 선점(조건부 체결 기록 등)을 붙여 같은 guardedBatch 로 실행한다. */
export interface RealEntryPlan {
  stmts: D1PreparedStatement[];
  reduced: number; // 반대 포지션에서 줄인 수량
  opened: number; // 새로 열거나 같은 방향에 합친 수량
  closedSide: string | null; // 줄인 포지션의 방향
  why?: 'liquidity' | 'margin'; // 요청을 다 못 채운 이유
  /** 순수 진입(반대 포지션 없음)인데 mark 로 따져도 감당 못 한다 — 호출부가 "최대 약 N 개"로 거부(strict 일 때만) */
  noMargin?: { available: number; effLev: number };
}
export function planRealEntry(
  env: Env,
  a: {
    uid: string;
    symbol: string;
    side: string;
    size: number;
    leverage: number;
    stopLoss: number | null;
    takeProfit: number | null;
    levels: BookLevels; // 먹을 쪽 호가(takeSideOf)
    mark: number; // 이 심볼 mark — 증거금 안내·줄인 몫의 미실현 계산용
    bal: number; // 그 지갑 잔고
    uPnL: number; // 그 지갑 미실현손익 합(줄이기 전)
    feeRate: number;
    held: PositionRow[]; // heldPositions
    strict: boolean;
    now: number;
  },
): RealEntryPlan {
  const { uid, symbol, side, size, feeRate, now } = a;
  const { opp, same } = splitHeld(a.held, side);
  const effLev = same ? same.leverage : a.leverage; // 물타기면 기존 레버리지 고정
  const col = balColOf(symbol);
  const claims: D1PreparedStatement[] = [];
  const rest: D1PreparedStatement[] = [];
  let levels = a.levels;
  let reduceCash = 0; // 줄인 몫이 잔고에 돌려주는 돈(증거금 + 실현손익 − 청산 수수료)
  let uPnLAfter = a.uPnL;
  let net: NetCut | null = null;
  let why: 'liquidity' | 'margin' | undefined;
  let openWant = size;

  if (opp) {
    const want = Math.min(size, opp.size);
    const w = walkBook(levels, want);
    if (w.filled > 0) {
      net = netCutOf(opp, w.filled, w.cost);
      const notional = net.price * net.cut.size;
      const fee = notional * feeRate;
      claims.push(positionClaimStmt(env, uid, opp, net.cut), guardStmt(env));
      reduceCash = net.cut.margin + net.pnl - fee;
      uPnLAfter = a.uPnL - netCutUpnl(net, a.mark);
      rest.push(
        ...feeAccrualStmts(env, uid, symbol, 'close', notional, feeRate, fee, now),
        orderRowStmt(env, uid, symbol, opp.side, net.price, net.cut.size, opp.leverage, 'close', net.pnl, now),
      );
      levels = dropLevels(levels, w.filled);
    }
    // 반대 포지션을 다 닫았을 때만 남는 수량을 연다(모자라면 호가가 먼저 끝난 것).
    if (net?.cut.full) openWant = size - net.cut.size;
    else {
      openWant = 0;
      if (w.filled < want - sizeEps(want)) why = 'liquidity';
    }
  }

  let opened = 0;
  let openCost = 0;
  if (openWant > sizeEps(size)) {
    const available = a.bal + uPnLAfter + reduceCash;
    const perUnit = (p: number) => p / effLev + p * feeRate;
    // ① 물량만큼으로 자르고 ② (순수 진입이면) 그 수량도 mark 로 따져 감당 못 하면 거부("최대 약 N 개") ③ 실제 호가 가격(슬리피지 포함)
    // 으로 다시 먹되 가용 안에서만 — 슬라이더 100% 처럼 mark 로 딱 맞춘 주문이 슬리피지만큼 모자라 통째로 거부되지 않게.
    const depth = walkBook(levels, openWant);
    if (depth.filled > 0) {
      if (a.strict && !net && a.mark * depth.filled * (1 / effLev + feeRate) > available) {
        return { stmts: [], reduced: 0, opened: 0, closedSide: null, noMargin: { available, effLev } };
      }
      // 여유는 각 항의 크기에 비례(줄인 몫의 실현손익·미실현이 크게 상쇄돼도 아래 크로스 가드가 부동소수 오차로 실패하지 않게).
      const slack = 1e-6 * (Math.abs(a.bal) + Math.abs(uPnLAfter) + Math.abs(reduceCash));
      const w = walkBook(levels, depth.filled, available - slack, perUnit);
      if (w.filled > 0) {
        opened = w.filled;
        const fillPx = w.cost / w.filled;
        const margin = w.cost / effLev;
        const fee = w.cost * feeRate;
        openCost = margin + fee;
        rest.push(
          ...feeAccrualStmts(env, uid, symbol, 'open', w.cost, feeRate, fee, now),
          ...positionAddStmts(env, { uid, symbol, side, price: fillPx, size: opened, leverage: effLev, margin, stopLoss: a.stopLoss, takeProfit: a.takeProfit, now }),
          orderRowStmt(env, uid, symbol, side, fillPx, opened, effLev, 'open', null, now),
        );
      }
      why = depth.filled < openWant - sizeEps(openWant) ? 'liquidity' : w.budgetCut || !(w.filled > 0) ? 'margin' : undefined;
    } else why = 'liquidity';
    if (!net && !(opened > 0) && a.strict) return { stmts: [], reduced: 0, opened: 0, closedSide: null, noMargin: depth.filled > 0 ? { available, effLev } : undefined };
  }

  // 잔고 — 여는 몫이 있으면 크로스 가드(잔고 − 여는 비용 + 돌려받는 돈 >= −줄인 뒤의 미실현), 줄이기만이면 그냥 더한다(환급).
  const delta = reduceCash - openCost;
  const bal: D1PreparedStatement[] =
    opened > 0
      ? [env.DB.prepare(`UPDATE users SET ${col} = ${col} + ? WHERE id = ? AND ${col} + ? >= ?`).bind(delta, uid, delta, -uPnLAfter), guardStmt(env)]
      : net
        ? [env.DB.prepare(`UPDATE users SET ${col} = ${col} + ? WHERE id = ?`).bind(delta, uid)]
        : [];
  return { stmts: [...claims, ...bal, ...rest], reduced: net?.cut.size ?? 0, opened, closedSide: net ? net.pos.side : null, why };
}

/** 원웨이 체결 안내(`notice`) — 반대 포지션을 줄였거나 요청을 다 못 채웠을 때. 에러가 아니다(체결된 만큼은 반영됐다). */
export function entryNotice(side: string, requested: number, reduced: number, opened: number, closedSide: string | null, why?: 'liquidity' | 'margin'): string | undefined {
  const name = (s: string | null) => (s === 'long' ? '롱' : '숏');
  const parts: string[] = [];
  if (reduced > 0) {
    parts.push(
      opened > 0
        ? `보유 ${name(closedSide)} ${qtyText(reduced)} 개를 청산하고 ${name(side)} ${qtyText(opened)} 개를 열었습니다`
        : `보유 ${name(closedSide)} 포지션에서 ${qtyText(reduced)} 개를 줄였습니다`,
    );
  }
  const filled = reduced + opened;
  if (why && filled < requested - sizeEps(requested)) {
    parts.push(
      why === 'liquidity'
        ? `호가 물량이 부족해 주문 ${qtyText(requested)} 개 중 ${qtyText(filled)} 개만 체결됐습니다 (나머지는 취소)`
        : `증거금 한도까지 ${qtyText(filled)} 개만 체결됐습니다 (주문 ${qtyText(requested)} 개)`,
    );
  }
  return parts.length ? parts.join(' · ') : undefined;
}
/** 서버 문구용 수량 — 유효숫자 12자리(부동소수 먼지만 털고), 아주 큰 값은 지수. */
export function qtyText(n: number): string {
  return n >= 1e15 ? n.toExponential(4) : Number(n.toPrecision(12)).toLocaleString('en-US', { maximumFractionDigits: 8 });
}

// ── D1 행 → 클라이언트 응답 형태 ────────────────────────────────
export interface UserRow {
  id: string;
  name: string;
  balance: number;
  krw_balance: number; // 원화 지갑(§ quoteOf) — ALTER 로 추가된 컬럼, DEFAULT 0
  refill_count: number;
  refill_date: string | null;
  ox_balance: number;
  total_volume: number;
  total_fees: number;
}

// ── 거래 수수료 / VIP 등급 ────────────────────────────────────────────────
// 등급은 **누적 거래대금(notional = 체결가 × 수량, 레버리지가 곱해진 명목금액)** 으로 결정된다.
// 증거금이 아니라 명목금액 기준이라 레버리지를 크게 쓸수록 등급이 빨리 오른다("레버리지 포함").
// 진입·청산 양쪽 모두 각자의 명목금액만큼 누적된다(거래소 관행과 동일).
// ⚠ 등급은 **표가 아니라 공식**이다(2026-08-09, 무한 레벨). 예전엔 VIP0~12 짜리 13행 상수표였고 1단계당
// 100배라, (a)등급이 12 에서 끝나 그 위로는 아무리 거래해도 변화가 없고 (b)한 칸이 100배라 RPG 로 치면
// "레벨이 12개뿐이고 다음 레벨까지 경험치 100배"인 구조였다. 지금은 등비수열 두 개로 무한히 이어진다:
//
//   등급 t 진입 거래대금 = VIP_BASE_VOLUME × VIP_VOLUME_GROWTH^(t-1)   (t>=1, VIP0 = 0)
//   등급 t 수수료율      = max(VIP_MIN_RATE, VIP_BASE_RATE × VIP_RATE_DECAY^t)
//
// 밸런스 근거:
//  · 거래대금 4배/등급 — 한 등급이 "조금만 더 하면 오른다"고 느껴지는 폭. 첫 등급이 1만 USDT 라 몇 번만
//    거래해도 VIP1 이 뜨고(초반 보상), 이후 VIP10=26억 · VIP20=2.7경 · VIP30=2.9해 · VIP40=3.1자 로 이어진다.
//    거래대금은 명목금액(레버리지 포함)이라 고배율 유저는 한 판에 몇 등급씩 뛴다 — 그래서 100배가 아니라
//    4배로 촘촘하게 썰어야 "레벨업"이 자주 일어난다. 현재 최상위 유저(~1e24)가 VIP34 근처.
//  · 요율 ×0.79/등급 — **옛 13행 표를 그대로 근사한 값**이다(옛 VIP1(1e6)≈새 VIP4, 옛 VIP4(1e12)≈새 VIP14
//    에서 요율이 거의 일치). 즉 등급 숫자만 촘촘해지고 "이만큼 거래하면 수수료가 이 정도" 라는 실제 경제는
//    바뀌지 않는다. 등급마다 -21% 라 5등급이면 대략 반토막.
//  · 하한 0.0000001% — 0 으로 두면 상위 등급의 거래가 거래소 수익에 전혀 안 잡힌다(랭킹 수수료 수익 표시가
//    멈춰버림). 대략 VIP54 부터 이 하한에 닿는다.
// ⚠ 표시 자릿수: 이 하한(1e-9)은 퍼센트로 0.0000001% 라 `fmtFeeRate` 가 소수 **8자리**까지 찍어야 한다
//   (6자리였을 땐 0.0000001% 가 "0" 으로 뭉개졌다). 상수를 더 내리면 그쪽도 같이 늘릴 것.
export const VIP_BASE_VOLUME = 1e4; // VIP1 진입 누적 거래대금(USDT)
export const VIP_VOLUME_GROWTH = 4; // 한 등급당 거래대금 배수
export const VIP_BASE_RATE = 0.0003; // VIP0 요율 = 0.03%
export const VIP_RATE_DECAY = 0.79; // 한 등급당 요율 배수
export const VIP_MIN_RATE = 1e-9; // 요율 하한 = 0.0000001%

/** 그 등급에 들어가는 데 필요한 누적 거래대금(VIP0 = 0). */
export function vipMinVolume(tier: number): number {
  if (!(tier > 0)) return 0;
  return VIP_BASE_VOLUME * Math.pow(VIP_VOLUME_GROWTH, tier - 1);
}

/** 그 등급의 수수료율(분수). */
export function vipRate(tier: number): number {
  if (!(tier > 0)) return VIP_BASE_RATE;
  return Math.max(VIP_MIN_RATE, VIP_BASE_RATE * Math.pow(VIP_RATE_DECAY, tier));
}

/** 누적 거래대금 → VIP 등급/수수료율/다음 등급 기준. 등급은 컬럼으로 저장하지 않고 항상 여기서
 * 파생한다(총거래량 하나만 진실원본이라 등급이 어긋날 여지가 없다).
 * ⚠ 로그로 구한 등급은 기준선에 정확히 걸친 값에서 부동소수 오차로 한 칸 어긋날 수 있어(1e4·4^k 를
 * 그대로 넣어도 지수가 k-1e-16 으로 나온다) 계산 뒤 실제 기준선과 대조해 보정한다. */
export function vipOf(totalVolume: number): { tier: number; rate: number; nextAt: number | null } {
  const v = totalVolume > 0 && isFinite(totalVolume) ? totalVolume : 0;
  let tier = 0;
  if (v >= VIP_BASE_VOLUME) {
    tier = Math.floor(Math.log(v / VIP_BASE_VOLUME) / Math.log(VIP_VOLUME_GROWTH) + 1e-9) + 1;
    // 경계 보정(최대 몇 회). 위/아래 양방향 모두 막는다.
    while (tier > 0 && v < vipMinVolume(tier)) tier--;
    while (v >= vipMinVolume(tier + 1)) tier++;
  }
  const next = vipMinVolume(tier + 1);
  return { tier, rate: vipRate(tier), nextAt: isFinite(next) ? next : null };
}

/** 등급표를 "현재 등급 주변 창" 으로만 만든다 — 등급이 무한이라 전부 내려보낼 수 없다. */
export function vipTierWindow(tier: number, before = 2, after = 6) {
  const from = Math.max(0, tier - before);
  const rows: { tier: number; minVolume: number; rate: number }[] = [];
  for (let t = from; t <= tier + after; t++) rows.push({ tier: t, minVolume: vipMinVolume(t), rate: vipRate(t) });
  return rows;
}

/** 이 유저의 현재 수수료율(누적 거래대금 기준). 체결 직전에 읽어 그 체결에 적용한다. */
export async function feeRateOf(env: Env, uid: string): Promise<number> {
  const row = await env.DB.prepare('SELECT total_volume FROM users WHERE id = ?')
    .bind(uid)
    .first<{ total_volume: number }>();
  return vipOf(row?.total_volume ?? 0).rate;
}

/**
 * 체결 1건의 수수료 부기 문장들 — 누적 거래대금/수수료 카운터 갱신 + `fee_ledger` 원장 기록.
 * ⚠ **잔고 차감은 여기서 하지 않는다**(호출부 담당) — 진입은 증거금과 함께 조건부 UPDATE 가드에
 * 합산해야 원자성이 유지되고, 청산은 환급액(`margin + pnl - fee`)에서 빼야 하기 때문이다. 여기서 또
 * 빼면 이중 차감된다. 체결을 쪼개서 처리하는 경로(OX 호가창 walking)는 청크마다 잔고만 정산하고
 * 이 부기는 **합계로 1번만** 부른다(원장이 청크 수만큼 불어나지 않게).
 */
export function feeAccrualStmts(
  env: Env,
  uid: string,
  symbol: string,
  kind: string, // 'open' | 'close' | 'liquidation'
  notional: number,
  rate: number,
  fee: number,
  now: number,
  /** 이 체결이 체결 테이프에 찍은 줄 수 — 2026-10-17 부터 계량값에 영향이 없다(§ _budget.rowsForFill, 테이프는 줄 수와 무관하게 1행).
   * 0/미지정이면 flat 단가에 이미 포함된 몫으로 본다. */
  prints = 0,
): D1PreparedStatement[] {
  // ⚠ 누적 거래대금(VIP)·수수료 수익·원장은 **USDT 환산**으로 쌓는다 — 원화 체결의 명목금액(원)을 그대로
  // 더하면 1,400배 부풀어 VIP 등급이 순식간에 치솟는다. 잔고에서 실제로 떼는 수수료(원)는 호출부 몫이다.
  const notionalUsdt = toUsdtValue(symbol, notional);
  const feeUsdt = toUsdtValue(symbol, fee);
  return [
    env.DB.prepare('UPDATE users SET total_volume = total_volume + ?, total_fees = total_fees + ? WHERE id = ?').bind(
      notionalUsdt,
      feeUsdt,
      uid,
    ),
    env.DB.prepare(
      'INSERT INTO fee_ledger (id, user_id, symbol, kind, notional, rate, fee, created_at) VALUES (?,?,?,?,?,?,?,?)',
    ).bind(crypto.randomUUID(), uid, symbol, kind, notionalUsdt, rate, feeUsdt, now),
    // ⚠ D1 쓰기 예산 계량(§ _budget.ts). **이 함수가 모든 체결 경로가 반드시 지나는 유일한 병목**이라
    // 여기 한 줄이면 시장가/지정가/지정가청산/SL·TP/조건부(1회성·반복)/강제청산/OX walking 이 전부 잡힌다
    // — 경로마다 흩뿌리면 새 체결 경로를 추가할 때 빠뜨리고, 그 누락이 곧 다음 청구서다.
    // 그래서 조건부 경로 등에 계량을 **따로 넣으면 이중 계산**이 된다(넣지 말 것).
    meterStmt(env, rowsForFill(prints)),
  ];
}
export interface SpotOrderRow {
  id: string;
  user_id: string;
  pair: string;
  side: string; // 'buy' | 'sell'
  price: number;
  size: number;
  orig_size: number;
  status: string; // 'open' | 'filled' | 'cancelled'
  created_at: number;
}
export interface SpotTradeRow {
  id: string;
  pair: string;
  buyer_id: string;
  seller_id: string;
  price: number;
  size: number;
  taker_side: string | null; // 'buy' | 'sell'
  created_at: number;
}
export interface PositionRow {
  id: string;
  user_id: string;
  symbol: string;
  side: string;
  entry_price: number;
  size: number;
  leverage: number;
  margin: number;
  opened_at: number;
  stop_loss: number | null;
  take_profit: number | null;
}
export interface PendingRow {
  id: string;
  user_id: string;
  symbol: string;
  side: string;
  size: number;
  leverage: number;
  limit_price: number;
  margin: number;
  stop_loss: number | null;
  take_profit: number | null;
  created_at: number;
  reduce_only: number; // 1이면 지정가 청산(reduce-only) — 체결 시 포지션을 열지 않고 반대 포지션을 줄인다
  last_fill_at: number | null; // 마지막 **부분** 체결 시각 — 재체결 간격 하한 판정용(§ spot.ts PARTIAL_FILL_COOLDOWN_MS)
}
export interface OrderRow {
  id: string;
  symbol: string;
  side: string;
  price: number;
  size: number;
  leverage: number;
  kind: string;
  pnl: number | null;
  created_at: number;
}
export interface ConditionalRow {
  id: string;
  user_id: string;
  symbol: string;
  side: string; // 'long' | 'short'
  size: number; // 1회성=남은(미체결) 목표 수량 / 무한=1회 실행 수량(고정)
  leverage: number;
  trigger_price: number;
  trigger_dir: string; // 'above'(>=) | 'below'(<=)
  created_at: number;
  // ── 무한(반복) 조건부 (2026-07-28) ──
  // ⚠ 마이그레이션 전 DB 에선 컬럼 자체가 없어 undefined 로 들어온다 → 읽을 땐 항상 `?? 기본값`.
  repeating?: number | null; // 1이면 체결돼도 삭제하지 않는다
  repeat_mode?: string | null; // 'continuous'(조건 참인 동안 계속) | 'rearm'(되돌아와야 재실행)
  armed?: number | null; // (rearm 전용) 1=트리거 대기 / 0=재무장 대기
  rearm_price?: number | null; // (rearm 전용) 재무장 가격(NULL 이면 trigger_price)
  cooldown_ms?: number | null; // (continuous 전용) 최소 재실행 간격 ms(0=폴링마다)
  last_fill_at?: number | null; // 마지막 실행 시각(ms)
  fill_count?: number | null; // 지금까지 실행된 횟수
  max_fills?: number | null; // 최대 실행 횟수(NULL=무제한)
}
/** 무한 조건부의 반복 방식 — 컬럼이 없거나 값이 이상하면 기본 'continuous'(조건 참인 동안 계속). */
export function repeatModeOf(c: ConditionalRow): 'continuous' | 'rearm' {
  return c.repeat_mode === 'rearm' ? 'rearm' : 'continuous';
}

/** ⚠ `continuous` 무한 조건부의 **재실행 간격 하한**(2026-08-01). 예전엔 0(=폴링마다 ≈1초)이 허용됐는데,
 * 그러면 주문 하나가 하루 8.6만 번 체결되고 체결 1건이 D1 에 ~18행을 쓰므로 **하루 155만 행 = 월 4,650만 행**
 * — 그 주문 하나로 월 rows written 포함분(5,000만)을 거의 다 먹는다($47 청구 사건 이후 계산, §6 D1 예산).
 * 5초로 두면 같은 주문이 월 930만 행이 되어 봇(600만)과 합쳐도 여유가 3배 남는다. DCA/물타기 용도에서
 * 1초와 5초의 체감 차이는 거의 없다(가격이 조건 아래에 머무는 시간은 보통 분 단위다).
 * ⚠ **저장값이 아니라 이 함수를 통해서만 판정할 것** — 하한 도입 전에 만들어진 기존 주문들이 DB 에
 * cooldown_ms=0 으로 남아 있어서, 생성 시점 검증만 고치면 그 주문들은 계속 1초 간격으로 돈다. */
export const MIN_CONTINUOUS_COOLDOWN_MS = 5_000;
export function effectiveCooldownMs(cooldownMs: number | null | undefined): number {
  return Math.max(MIN_CONTINUOUS_COOLDOWN_MS, cooldownMs ?? 0);
}

/** 로그인 사용자의 전체 상태(잔고+포지션+주문) 조회.
 * marks: 이미 받아둔 마크가격 맵(대개 checkTriggers 가 방금 fetch 한 것) — 넘기면 그대로 재사용해
 * 추가 시세 fetch 를 피한다. 안 넘기고 보유 심볼이 있으면 여기서 한 번 조회한다. 응답의 markPrices 는
 * 클라가 서버와 "동일한 시세"로 청산가/평가자산을 즉시(폴링 지연 없이) 계산하게 해준다(§청산가 표시). */
/** checkTriggers 가 이미 읽어둔 그 유저의 계정 데이터(§ _trading.ts scanTriggers). 넘기면 loadState 가
 * positions/pending_orders/conditional_orders 를 **다시 읽지 않는다** — 폴링 하나가 같은 세 테이블을 두
 * 번 읽던 것을 없앤다. 트리거 평가가 뭔가 바꿨을 수 있으면 호출자가 넘기지 않으므로(그때는 null) 항상
 * 최신 데이터가 응답에 실린다. */
export interface StateSnapshot {
  positions: PositionRow[];
  pendings: PendingRow[];
  conditionals: ConditionalRow[];
}

type StateRows = { user: UserRow | null; orders: OrderRow[]; positions: PositionRow[]; pending: PendingRow[]; conditionals: ConditionalRow[] };
const USER_COLS_SQL = 'SELECT id, name, balance, krw_balance, refill_count, refill_date, total_volume, total_fees FROM users WHERE id = ?';
// ⚠ 주문내역은 **증분으로** 준다(2026-08-14, 읽기 절감). 이 목록은 화면에 그대로 쌓아두는 이력이라 폴링마다 같은 50행을 다시 읽을 이유가
// 없는데, 그게 `/api/state` 읽기 65행 중 50행이었다(폴링 2.5초 → 시간당 7.2만 행). 클라가 가진 마지막 주문 시각을 보내면 그 이후 것만
// 읽으므로 평상시 0~1행이다. ⚠ 경계는 `>=` 다 — 같은 밀리초에 두 건이 체결되면 `>` 는 뒤엣것을 영영 건너뛴다. 대신 경계 1건이 중복으로
// 오므로 **클라가 id 로 중복을 제거**한다(useTradingStore.apply).
const ordersStmt = (env: Env, uid: string, ordersSince?: number) =>
  ordersSince
    ? env.DB.prepare(
        'SELECT id, symbol, side, price, size, leverage, kind, pnl, created_at FROM orders WHERE user_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 50',
      ).bind(uid, ordersSince)
    : env.DB.prepare(
        'SELECT id, symbol, side, price, size, leverage, kind, pnl, created_at FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 50',
      ).bind(uid);
/** loadState 응답의 머리 — 계정 행 + 주문내역(증분). 통합 폴링은 이걸 봇 상태 행과 **같은 batch 로** 미리 읽어 넘긴다(§ _trading accountReads). */
export interface StateHead {
  user: UserRow | null;
  orders: OrderRow[];
}
/** StateHead 를 읽는 문장 둘(순서 = parseStateHead). */
export function stateHeadStmts(env: Env, uid: string, ordersSince?: number): D1PreparedStatement[] {
  return [env.DB.prepare(USER_COLS_SQL).bind(uid), ordersStmt(env, uid, ordersSince)];
}
export function parseStateHead(r: D1Result[]): StateHead {
  return { user: (r[0].results[0] as UserRow | undefined) ?? null, orders: r[1].results as OrderRow[] };
}
/** loadState 의 읽기 전부 — 머리(계정·주문내역) + 포지션 · 대기 주문 · 조건부(순서 = parseStateRows).
 * 체결 batch **끝에** 얹으면 쓰기 직후의 상태를 같은 왕복에 받는다(§ order.ts open/close, 2026-12-09 — 응답용 읽기 왕복 하나가 사라진다).
 * ⚠ 쓰기 batch 에 얹으면 이 SELECT 가 실패할 때 쓰기도 함께 되돌려진다 — 운영 DB 에 늘 있는 테이블만 읽는 문장이라 얹을 수 있는 것이다.
 * 여기에 새 테이블을 읽는 문장을 더할 땐 그 테이블이 없을 수 있는지부터 볼 것. */
export function stateReadStmts(env: Env, uid: string, ordersSince?: number): D1PreparedStatement[] {
  return [
    ...stateHeadStmts(env, uid, ordersSince),
    env.DB.prepare('SELECT * FROM positions WHERE user_id = ? ORDER BY opened_at DESC').bind(uid),
    env.DB.prepare('SELECT * FROM pending_orders WHERE user_id = ? ORDER BY created_at DESC').bind(uid),
    env.DB.prepare('SELECT * FROM conditional_orders WHERE user_id = ? ORDER BY created_at DESC').bind(uid),
  ];
}
/** stateReadStmts 의 결과 → loadState 에 넘길 머리·스냅샷(넘기면 loadState 는 아무것도 읽지 않는다). */
export function parseStateRows(r: D1Result[]): { head: StateHead; snapshot: StateSnapshot } {
  return {
    head: parseStateHead(r),
    snapshot: { positions: r[2].results as PositionRow[], pendings: r[3].results as PendingRow[], conditionals: r[4].results as ConditionalRow[] },
  };
}
/** loadState 의 읽기 — batch 한 번(§ loadState). 목록이 필요 없으면(스냅샷 재사용) 계정·주문내역 둘만. */
async function loadStateRows(env: Env, uid: string, ordersSince: number | undefined, lists: boolean): Promise<StateRows> {
  const r = await env.DB.batch(lists ? stateReadStmts(env, uid, ordersSince) : stateHeadStmts(env, uid, ordersSince));
  return {
    user: (r[0].results[0] as UserRow | undefined) ?? null,
    orders: r[1].results as OrderRow[],
    positions: lists ? (r[2].results as PositionRow[]) : [],
    pending: lists ? (r[3].results as PendingRow[]) : [],
    conditionals: lists ? (r[4].results as ConditionalRow[]) : [],
  };
}
/** batch 가 깨졌을 때(조건부 테이블이 없는 옛 DB 등)의 예전 방식 — 하나씩, 조건부는 없으면 빈 배열. */
async function loadStateRowsSeq(env: Env, uid: string, ordersSince: number | undefined, lists: boolean): Promise<StateRows> {
  const user = await env.DB.prepare(USER_COLS_SQL).bind(uid).first<UserRow>();
  const orders = (await ordersStmt(env, uid, ordersSince).all<OrderRow>()).results;
  if (!lists) return { user, orders, positions: [], pending: [], conditionals: [] };
  const positions = (await env.DB.prepare('SELECT * FROM positions WHERE user_id = ? ORDER BY opened_at DESC').bind(uid).all<PositionRow>()).results;
  const pending = (await env.DB.prepare('SELECT * FROM pending_orders WHERE user_id = ? ORDER BY created_at DESC').bind(uid).all<PendingRow>()).results;
  let conditionals: ConditionalRow[] = [];
  try {
    conditionals = (await env.DB.prepare('SELECT * FROM conditional_orders WHERE user_id = ? ORDER BY created_at DESC').bind(uid).all<ConditionalRow>()).results;
  } catch {
    /* conditional_orders 테이블 미생성(마이그레이션 전) — 조건부 없음으로 처리 */
  }
  return { user, orders, positions, pending, conditionals };
}

export async function loadState(
  env: Env,
  uid: string,
  marks?: Record<string, number>,
  ordersSince?: number,
  snapshot?: StateSnapshot | null,
  /** 스냅샷과 **같은 batch** 로 미리 읽은 계정 행·주문내역(§ StateHead) — 스냅샷이 있을 때만 쓴다(없으면 어차피 전부 다시 읽는다). */
  head?: StateHead | null,
) {
  // ⚠⚠ 읽기는 **batch 한 번**(2026-11-20) — 계정 · 주문내역(증분) · (스냅샷이 없으면) 포지션 · 대기 주문 · 조건부. 예전엔 하나씩
  // 차례로 5번 오갔다(DB 는 서울, 함수는 접속한 엣지라 왕복 한 번이 50~150ms — § spot.ts matchMarketOxOrder). batch 가 깨지면(조건부
  // 테이블이 없는 옛 DB 등) 아래 `loadStateRowsSeq` 로 예전처럼 하나씩. 통합 폴링은 스냅샷·머리를 미리 읽어 넘겨 **0번**이다(2026-12-09).
  const rows: StateRows =
    snapshot && head
      ? { user: head.user, orders: head.orders, positions: [], pending: [], conditionals: [] }
      : await loadStateRows(env, uid, ordersSince, !snapshot).catch(() => loadStateRowsSeq(env, uid, ordersSince, !snapshot));
  const user = rows.user;
  if (!user) return null;
  const vip = vipOf(user.total_volume ?? 0);
  const refillsLeft = user.refill_date === todayKst() ? Math.max(0, REFILL_DAILY_LIMIT - user.refill_count) : REFILL_DAILY_LIMIT;
  // ⚠ 정렬은 SQL 이 아니라 메모리에서 — 재사용 스냅샷은 `ORDER BY` 없이 읽힌 것이라, 여기서 맞추지
  // 않으면 목록 순서가 폴링마다 들쭉날쭉해진다(클라는 서버 순서를 그대로 그린다).
  // ⚠ 주문내역은 **증분으로** 준다(2026-08-14, 읽기 절감 — § loadStateRows).
  const positions = snapshot ? [...snapshot.positions].sort((a, b) => b.opened_at - a.opened_at) : rows.positions;
  const orders = rows.orders;
  const pending = snapshot ? [...snapshot.pendings].sort((a, b) => b.created_at - a.created_at) : rows.pending;
  const conditionals: ConditionalRow[] = snapshot ? [...snapshot.conditionals].sort((a, b) => b.created_at - a.created_at) : rows.conditionals;
  const heldSymbols = [
    ...new Set([...positions.map((p) => p.symbol), ...pending.map((p) => p.symbol), ...conditionals.map((c) => c.symbol)]),
  ];
  const markPrices = marks ?? (heldSymbols.length ? await fetchPrices(env, heldSymbols) : {});
  return {
    name: user.name,
    balance: user.balance,
    krwBalance: user.krw_balance ?? 0,
    refillsLeft,
    markPrices,
    // VIP 등급은 누적 거래대금에서 파생(저장 안 함) — 클라는 뱃지/수수료 예상액 표시에만 쓴다.
    vipTier: vip.tier,
    feeRate: vip.rate,
    vipNextAt: vip.nextAt,
    // 현재 등급 구간의 하한(진행률 계산용) — 등급이 무한이라 클라가 표에서 찾아 쓰던 방식은 못 쓴다.
    vipFrom: vipMinVolume(vip.tier),
    // 등급표는 **현재 등급 주변 창**만 내려보낸다(무한 등급이라 전부 못 보냄). 클라에 같은 공식을 또
    // 적어두면 서버 기준이 바뀔 때 조용히 어긋난다(수수료는 서버가 떼므로 화면만 틀리게 된다).
    vipTiers: vipTierWindow(vip.tier),
    // 등급 곡선 파라미터 — 모달이 "한 등급당 거래대금 ×4 · 수수료 ×0.79" 를 설명하는 데 쓴다(하드코딩 금지).
    vipCurve: { baseVolume: VIP_BASE_VOLUME, growth: VIP_VOLUME_GROWTH, decay: VIP_RATE_DECAY, minRate: VIP_MIN_RATE },
    totalVolume: user.total_volume ?? 0,
    totalFees: user.total_fees ?? 0,
    positions: positions.map((p) => ({
      id: p.id,
      symbol: p.symbol,
      side: p.side,
      entryPrice: p.entry_price,
      size: p.size,
      leverage: p.leverage,
      // 실제로 잠긴 증거금 — 진입가×수량÷레버리지와 다를 수 있다(레버리지가 다른 물타기·지정가 체결). 화면의 평가자산·
      // 청산가 추정이 서버 강제청산과 같은 값을 쓰게 그대로 내려준다.
      margin: p.margin,
      openedAt: p.opened_at,
      stopLoss: p.stop_loss,
      takeProfit: p.take_profit,
    })),
    // true 면 위 `orders` 는 전체 목록이 아니라 **증분**이다 → 클라는 교체가 아니라 기존 목록에 합친다.
    ordersPartial: ordersSince != null,
    orders: orders.map((o) => ({
      id: o.id,
      symbol: o.symbol,
      side: o.side,
      price: o.price,
      size: o.size,
      leverage: o.leverage,
      kind: o.kind,
      pnl: o.pnl,
      createdAt: o.created_at,
    })),
    pendingOrders: pending.map((p) => ({
      id: p.id,
      symbol: p.symbol,
      side: p.side,
      size: p.size,
      leverage: p.leverage,
      limitPrice: p.limit_price,
      margin: p.margin, // 이 주문에 잠긴 증거금(지정가 청산은 0) — 평가자산에 들어간다(§ _trading bankruptWallets)
      stopLoss: p.stop_loss,
      takeProfit: p.take_profit,
      createdAt: p.created_at,
      reduceOnly: !!p.reduce_only,
    })),
    conditionalOrders: conditionals.map((c) => ({
      id: c.id,
      symbol: c.symbol,
      side: c.side,
      size: c.size,
      leverage: c.leverage,
      triggerPrice: c.trigger_price,
      triggerDir: c.trigger_dir,
      createdAt: c.created_at,
      // 무한(반복) 조건부 — 마이그레이션 전 DB 는 컬럼이 없어 undefined 라 기본값으로 방어한다.
      repeating: !!(c.repeating ?? 0),
      repeatMode: repeatModeOf(c),
      armed: (c.armed ?? 1) !== 0,
      rearmPrice: c.rearm_price ?? null,
      cooldownMs: c.cooldown_ms ?? 0,
      lastFillAt: c.last_fill_at ?? null,
      fillCount: c.fill_count ?? 0,
      maxFills: c.max_fills ?? null,
    })),
  };
}
