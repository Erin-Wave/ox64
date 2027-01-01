// ── 가상 코인 목록 · 상장 · 상폐(2027-01-01) ─────────────────────────────────────────────────────
// 가상 코인 하나 = D1 `spot_bot_state` 한 행이다. 상장·상폐는 그 행의 네 칸으로 정하고, 운영자가 화면(src/components/CoinAdmin.tsx
// → /api/coins)에서 바꾼다 — 코드 수정도 배포도 필요 없다. 예전엔 목록이 코드 네 곳에 박혀 있어 코인마다 배포했다.
//
//   list_at      상장 시각(ms). 그 전엔 목록에만 보이고 시장이 없다. NULL = 처음부터 있던 코인
//   list_price   상장가(카운트다운 표시용 — 시작 가격 자체는 ref_price)
//   delist_at    상폐 시각(ms). NULL = 예정 없음
//   settle_price 정산가. 상폐 시각이 지나면 **딱 한 번** 정해지고(freezeCoins) 그때부터 그 코인은 멈춘다
//
// 상폐 순서: ①예약(delist_at) — 거래는 계속되지만 **유저 체결이 가격을 옮기지 않는다**(§ spot.ts USER_IMPACT_SQL. 예약한 순간부터인
// 이유: 정산 시각은 공개돼 있어서, 그 직전에 크게 사서 정산가를 끌어올리는 길을 남기면 안 된다) ②시각이 되면 정산가 확정
// ③유저마다 포지션을 정산가로 정산하고 대기 주문은 증거금을 돌려주며 지운다(§ _trading.ts settleDelisted) ④차트 기록을 나눠
// 지우고 행까지 지운다(cleanupDelisted) — 그러면 같은 이름을 다시 쓸 수 있다.
//
// ⚠ 이 파일은 `_shared.ts` 에서 **타입만** import 한다(`_shared` 가 이 파일을 런타임에 쓴다 — `_budget.ts` 와 같은 이유).
import type { D1PreparedStatement, Env } from './_shared';
import { meterRows, meterStmt } from './_budget';

export interface CoinRow {
  id: string; // 페어('OXUSDT')
  list_at: number | null;
  list_price: number | null;
  delist_at: number | null;
  settle_price: number | null;
}
export const COIN_COLS = 'id, list_at, list_price, delist_at, settle_price';
type CoinTimes = Pick<CoinRow, 'list_at' | 'delist_at' | 'settle_price'>;

/** scheduled = 상장 전 · live = 거래 중 · closing = 거래 중(상폐 예정) · delisted = 상폐됨(정산 중이거나 끝남). */
export type CoinPhase = 'scheduled' | 'live' | 'closing' | 'delisted';
export function phaseOf(c: CoinTimes, now = Date.now()): CoinPhase {
  if (c.settle_price != null || (c.delist_at != null && now >= c.delist_at)) return 'delisted';
  if (c.list_at != null && now < c.list_at) return 'scheduled';
  return c.delist_at != null ? 'closing' : 'live';
}
/** 지금 시장이 열려 있는가(봇이 돌고 주문을 받는다). */
export const isOpenCoin = (c: CoinTimes, now = Date.now()): boolean => {
  const p = phaseOf(c, now);
  return p === 'live' || p === 'closing';
};
/** 상폐 시각이 지났는데 정산가가 아직 없다 — 먼저 본 쪽이 freezeCoins 로 확정한다. */
export const needsFreeze = (c: CoinTimes, now = Date.now()): boolean => c.settle_price == null && c.delist_at != null && now >= c.delist_at;

/** ⚠ 동시에 살아 있을 수 있는 가상 코인 수. 코인 하나가 아무도 안 봐도 하루 ~1,600행을 쓰고, 가장 바빴던 날이 되풀이돼도 새 진입
 * 차단선 아래인 게 여기까지다(docs/VIRTUAL_COIN.md "코인을 늘릴 때"). 올리기 전에 그 계산부터 다시 할 것. */
export const MAX_COINS = 14;
/** `from` 부터 앞으로 동시에 살아 있는 코인 수의 최대 — 예약된 상장·상폐까지 반영한다(곧 사라질 코인 자리에 새 코인을 미리 예약할 수 있게). */
export function peakCoins(coins: CoinTimes[], from: number): number {
  const starts = [from, ...coins.map((c) => c.list_at ?? 0).filter((t) => t > from)];
  return Math.max(
    ...starts.map((t) => coins.filter((c) => c.settle_price == null && (c.list_at ?? 0) <= t && (c.delist_at == null || c.delist_at > t)).length),
  );
}

// ── isolate 캐시 ──────────────────────────────────────────────────────────────────────────────
// 목록은 거의 안 바뀌는데 모든 폴링이 쓴다 — 캐시하고, 낡으면 **이미 도는 읽기 batch 에 얹어** 새로 읽는다(왕복 0, § _budget meterStale 과
// 같은 방식). ⚠ 이 캐시로 정하는 건 "화면에 보낼 목록"과 "미리 거절"뿐이다. 돈이 걸린 판정(체결·포지션 열기·정산)은 늘 그 batch 에서
// 읽은 **행 자체**로 한다 — 캐시는 몇십 초 낡을 수 있다.
let cache: { at: number; rows: Map<string, CoinRow> } | null = null;
let dirty = false; // 캐시가 옛 목록인 걸 알았다(§ noteCoin)
let lastMissAt = 0; // 모르는 이름 때문에 다시 읽은 시각 — 아무 이름이나 계속 보내도 몇 초에 한 번만 읽게
const FRESH_MS = 30_000; // 이보다 낡으면 다음 읽기 batch 에 얹는다
const MAX_AGE_MS = 120_000; // 이보다 낡으면 따로라도 읽는다
const MISS_GAP_MS = 3_000;

export const coinsStmt = (env: Env): D1PreparedStatement => env.DB.prepare(`SELECT ${COIN_COLS} FROM spot_bot_state`);
const pick = (r: CoinRow): CoinRow => ({
  id: r.id,
  list_at: r.list_at ?? null,
  list_price: r.list_price ?? null,
  delist_at: r.delist_at ?? null,
  settle_price: r.settle_price ?? null,
});
/** batch 로 읽은 전체 목록을 캐시에 넣는다. */
export function primeCoins(rows: CoinRow[]): void {
  dirty = false;
  cache = { at: Date.now(), rows: new Map(rows.map((r) => [r.id, pick(r)])) };
}
/** 다른 일로 읽은 코인 한 행 — 캐시의 그 코인만 새 값으로(보고 있는 코인의 상폐는 다음 전체 읽기를 안 기다린다). 캐시와 달랐으면 다른
 * isolate 가 목록을 바꾼 것이라 다음 읽기 batch 에서 전체를 다시 읽는다 — 클라는 `at` 이 더 새 목록만 받으므로(§ coinsForClient) 이 한 칸만
 * 고쳐서는 화면에 안 간다. */
export function noteCoin(r: CoinRow): void {
  if (!cache) return;
  const next = pick(r);
  const old = cache.rows.get(r.id);
  if (!old || old.list_at !== next.list_at || old.delist_at !== next.delist_at || old.settle_price !== next.settle_price) dirty = true;
  cache.rows.set(r.id, next);
}
export const coinsStale = (): boolean => !cache || dirty || Date.now() - cache.at >= FRESH_MS;
/** 목록을 확보한다 — 캐시가 있으면 왕복 0. `need` 가 목록에 없으면(다른 isolate 가 방금 상장했을 수 있다) 한 번 더 읽는다. */
export async function ensureCoins(env: Env, need?: string): Promise<void> {
  const now = Date.now();
  const missing = need !== undefined && cache !== null && !cache.rows.has(need) && now - Math.max(lastMissAt, cache.at) >= MISS_GAP_MS;
  if (cache && now - cache.at < MAX_AGE_MS && !missing) return;
  if (missing) lastMissAt = now;
  primeCoins((await coinsStmt(env).all<CoinRow>()).results);
}
export const coinOf = (id: string): CoinRow | null => cache?.rows.get(id) ?? null;
/** 캐시에 있는 전 코인(없으면 빈 배열 — 꼭 있어야 하면 ensureCoins 먼저). */
export const coinRows = (): CoinRow[] => (cache ? [...cache.rows.values()] : []);

/** 클라에 보내는 목록(§ _shared loadState) — 뜻이 있는 칸만. null = 아직 못 읽었다(클라는 가진 목록을 그대로 쓴다). */
export interface CoinOut {
  symbol: string;
  listAt?: number; // 상장 전에만
  listPrice?: number;
  delistAt?: number;
  settlePrice?: number;
}
/** `at` = 이 isolate 가 목록을 읽은 시각. 응답마다 다른 isolate 가 답하고 캐시 나이가 제각각이라, 클라는 가진 것보다 먼저 읽은 목록을 버린다
 * (안 그러면 방금 상장한 코인이 30초 동안 목록에서 깜빡인다). */
export function coinsForClient(now = Date.now()): { at: number; list: CoinOut[] } | null {
  if (!cache) return null;
  const list = [...cache.rows.values()].map((c) => {
    const o: CoinOut = { symbol: c.id };
    if (c.list_at != null && now < c.list_at) {
      o.listAt = c.list_at;
      if (c.list_price != null) o.listPrice = c.list_price;
    }
    if (c.delist_at != null) o.delistAt = c.delist_at;
    if (c.settle_price != null) o.settlePrice = c.settle_price;
    return o;
  });
  return { at: cache.at, list };
}

const kst = (ms: number) => new Date(ms + 9 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');
/** 이 가상 코인에 새 주문을 낼 수 없는 이유(없으면 null). */
export async function entryRefusal(env: Env, symbol: string): Promise<string | null> {
  await ensureCoins(env, symbol);
  const c = coinOf(symbol);
  if (!c) return '알 수 없는 심볼';
  const p = phaseOf(c);
  if (p === 'scheduled') return `상장 전입니다 — ${kst(c.list_at!)} (한국 시간)에 거래가 열립니다`;
  return p === 'delisted' ? DELISTED_MSG : null;
}
export const DELISTED_MSG = '상장 폐지된 코인입니다';

/** 코인 관리 계정인가 — Pages 비밀값 `COIN_ADMINS`(사용자 **id** 쉼표 구분). 비면 아무도 아니다(§ _tf.ts TF_VIEWERS 와 같은 방식). */
export const isCoinAdmin = (env: Env, uid: string): boolean =>
  (env.COIN_ADMINS ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .includes(uid);

// ── 쓰기 ──────────────────────────────────────────────────────────────────────────────────────
/** 이 코인이 **지금 열려 있을 때만** batch 를 통과시키는 문장(§ _shared 가드 문장) — 포지션을 여는 모든 길이 지난다(positionAddStmts).
 * 미리 읽은 값으로는 상장 전이 아니었어도, 커밋되는 순간 이미 정산가가 정해졌으면 그 체결은 통째로 되돌려진다. */
export function coinOpenGuardStmt(env: Env, id: string, now: number): D1PreparedStatement {
  return env.DB.prepare(
    `SELECT json(CASE WHEN EXISTS (SELECT 1 FROM spot_bot_state WHERE id = ? AND settle_price IS NULL AND (delist_at IS NULL OR delist_at > ?) AND (list_at IS NULL OR list_at <= ?)) THEN '1' ELSE 'ox64-guard' END)`,
  ).bind(id, now, now);
}

// 정산가 = 상폐 시각의 봇 공정가(fair)를 호가 단위(유효숫자 4자리)로. ⚠ ref_price 가 아니라 fair 다 — ref_price 는 유저 지정가(벽)에
// 가로막혀 있을 수 있어 벽으로 정산가를 붙들 수 있다. fair 가 비정상이면(0·두 배 넘게 어긋남, § spot.ts toBotState) ref_price.
const SETTLE_SQL = `CAST(printf('%.3e', CASE WHEN fair > ref_price / 2 AND fair < ref_price * 2 THEN fair ELSE ref_price END) AS REAL)`;
/** 상폐 시각이 지난 코인의 정산가를 확정한다 — 코인마다 문장 하나라 여럿이 동시에 불러도 첫 번째만 정한다. 사다리·테이프·
 * 진행 중 봉을 비우고 book_version 을 올려서, 그 전에 읽고 계산하던 봇 커밋·사다리 되쓰기는 전부 빗나간다. 반환 = 확정 뒤의 행들. */
export async function freezeCoins(env: Env, ids: string[], now = Date.now()): Promise<(CoinRow & { ref_price: number })[]> {
  if (ids.length === 0) return [];
  const res = await env.DB.batch([
    ...ids.map((id) =>
      env.DB.prepare(
        `UPDATE spot_bot_state SET settle_price = ${SETTLE_SQL}, ref_price = ${SETTLE_SQL}, fair = ${SETTLE_SQL}, book_json = NULL, tape_json = NULL, live_json = NULL, pack_json = NULL, book_version = book_version + 1
          WHERE id = ? AND settle_price IS NULL AND delist_at IS NOT NULL AND delist_at <= ?`,
      ).bind(id, now),
    ),
    env.DB.prepare(`SELECT ${COIN_COLS}, ref_price FROM spot_bot_state WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids),
  ]);
  const rows = res[res.length - 1].results as (CoinRow & { ref_price: number })[];
  for (const r of rows) {
    noteCoin(r);
    if (res[ids.indexOf(r.id)].meta.changes) console.log(`[coins] ${r.id} 상폐 — 정산가 ${r.settle_price}`);
  }
  return rows;
}

// ── 상폐된 코인의 기록 정리(cron) ────────────────────────────────────────────────────────────────
// 차트 기록(1분봉 묶음·봉)을 분마다 조금씩 지우고, 다 지우면 코인 행까지 지운다 → 그 이름을 다시 상장할 수 있다. 주문내역·수수료 원장은
// 남는다. ⚠ 지우는 것도 쓰기라(행 하나 = 2행) 오늘 사용량이 적을 때만 한다 — 거래가 먼저다. 며칠 안 산 코인은 기록이 얼마 안 되니
// 조금 더 쓴 날에도 지운다(시험 삼아 올렸다 내린 이름을 바로 다시 쓸 수 있게). OX·EW 처럼 오래된 코인은 몇 주에 걸쳐 지워진다.
const CLEANUP_DELAY_MS = 10 * 60_000; // 상폐 뒤 이만큼은 둔다(정산이 먼저, 다른 isolate 의 낡은 캐시가 사라지게)
const CLEANUP_ROWS = 100; // 분당 테이블마다
const CLEANUP_DAY_ROWS = 20_000; // 오늘 계량값이 이보다 적을 때만
const CLEANUP_DAY_ROWS_SHORT = 60_000; // 짧게 있던 코인은 여기까지
const SHORT_LIVED_MS = 3 * 86_400_000;

/** 정산이 끝난 상폐 코인 하나의 기록을 한 조각 지운다(cron 이 분마다). 반환 = 한 일(로그용), 할 게 없으면 null. */
export async function cleanupDelisted(env: Env): Promise<string | null> {
  await ensureCoins(env);
  const now = Date.now();
  const done = coinRows().filter((c) => c.settle_price != null && c.delist_at != null && now - c.delist_at >= CLEANUP_DELAY_MS);
  if (done.length === 0) return null;
  const used = (await meterRows(env)).day;
  for (const c of done) {
    const short = c.list_at != null && c.delist_at! - c.list_at < SHORT_LIVED_MS;
    if (used >= (short ? CLEANUP_DAY_ROWS_SHORT : CLEANUP_DAY_ROWS)) continue;
    const held = `EXISTS (SELECT 1 FROM positions WHERE symbol = ?1) OR EXISTS (SELECT 1 FROM pending_orders WHERE symbol = ?1) OR EXISTS (SELECT 1 FROM conditional_orders WHERE symbol = ?1)`;
    const left = await env.DB.prepare(`SELECT ${held} AS n`).bind(c.id).first<{ n: number }>();
    if (left?.n) continue; // 아직 정산할 게 남았다 — 기록은 그다음
    const res = await env.DB.batch(
      ['spot_candle_packs', 'spot_candles'].map((t) =>
        env.DB.prepare(`DELETE FROM ${t} WHERE rowid IN (SELECT rowid FROM ${t} WHERE pair = ? LIMIT ${CLEANUP_ROWS})`).bind(c.id),
      ),
    );
    const n = res.reduce((a, r) => a + (r.meta.changes ?? 0), 0);
    if (n > 0) {
      await meterStmt(env, n * 2 + 1).run();
      return `${c.id} 기록 ${n}행`;
    }
    const gone = await env.DB.batch([
      env.DB.prepare(`DELETE FROM spot_bot_state WHERE id = ?1 AND settle_price IS NOT NULL AND NOT (${held})`).bind(c.id),
      env.DB.prepare('DELETE FROM bot_inventory WHERE pair = ?1 AND NOT EXISTS (SELECT 1 FROM spot_bot_state WHERE id = ?1)').bind(c.id),
    ]);
    if (gone[0].meta.changes) cache?.rows.delete(c.id);
    return `${c.id} 정리 끝`;
  }
  return null;
}
