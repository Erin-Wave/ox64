import { type Ctx, type Env, KRW_SYMBOLS, bad, getSession, isVirtualSymbol, json, missingEnv, roundVirtual, safe } from '../_shared';
import { COIN_COLS, type CoinRow, MAX_COINS, coinsForClient, coinsStmt, freezeCoins, isCoinAdmin, peakCoins, phaseOf, primeCoins } from '../_coins';

/**
 * /api/coins — 가상 코인 상장·상폐(운영자 전용 — § _coins.ts isCoinAdmin). 화면은 src/components/CoinAdmin.tsx.
 *   GET                                         전 코인의 상태 · 지금 가격 · 걸린 포지션과 주문 수
 *   POST { action: 'list', name, price, at? }   상장. at(ms)을 안 주면 지금 바로
 *   POST { action: 'unlist', symbol }           상장 예약 취소(아직 안 열린 코인만)
 *   POST { action: 'delist', symbol, at? }      상폐. at 을 안 주면 지금 바로. 이미 예약돼 있으면 시각을 바꾼다
 *   POST { action: 'undelist', symbol }         상폐 예약 취소(그 시각 전까지만)
 * 응답은 언제나 바뀐 뒤의 전체 상태다. 포지션 정산은 여기서 하지 않는다 — 유저마다 다음 점검(접속 중이면 2~3초, 아니면 1분 안의 cron)이 한다.
 * ⚠ 상태를 바꾸는 문장은 전부 **조건부**이고 바뀐 행 수를 확인한다 — 화면을 열어 둔 사이 시각이 지났을 수 있다.
 */
export function onRequestGet({ request, env }: Ctx): Promise<Response> {
  return safe(async () => (await denied(request, env)) ?? json(await view(env)));
}
export function onRequestPost({ request, env }: Ctx): Promise<Response> {
  return safe(async () => (await denied(request, env)) ?? act(request, env));
}

async function denied(request: Request, env: Env): Promise<Response | null> {
  const envErr = missingEnv(env);
  if (envErr) return bad(envErr, 500);
  const sess = await getSession(request, env);
  if (!sess) return bad('unauthorized', 401);
  return isCoinAdmin(env, sess.uid) ? null : bad('코인 관리 권한이 없습니다', 403);
}

async function view(env: Env) {
  const [coins, held] = await env.DB.batch([
    env.DB.prepare(`SELECT ${COIN_COLS}, ref_price FROM spot_bot_state ORDER BY rowid`),
    env.DB.prepare(
      `SELECT symbol, SUM(k) AS positions, SUM(1 - k) AS orders FROM (
         SELECT symbol, 1 AS k FROM positions UNION ALL SELECT symbol, 0 FROM pending_orders UNION ALL SELECT symbol, 0 FROM conditional_orders
       ) WHERE symbol IN (SELECT id FROM spot_bot_state) GROUP BY symbol`,
    ),
  ]);
  const rows = coins.results as (CoinRow & { ref_price: number })[];
  primeCoins(rows); // 이 isolate 는 바로 새 목록으로(다른 isolate 는 30초 안에 — § _coins.ts 캐시)
  const n = new Map((held.results as { symbol: string; positions: number; orders: number }[]).map((h) => [h.symbol, h]));
  return {
    max: MAX_COINS,
    rows: rows.map((c) => ({
      symbol: c.id,
      price: c.ref_price,
      listAt: c.list_at,
      listPrice: c.list_price,
      delistAt: c.delist_at,
      settlePrice: c.settle_price,
      positions: n.get(c.id)?.positions ?? 0,
      orders: n.get(c.id)?.orders ?? 0,
    })),
    coins: coinsForClient(), // 이 화면을 연 사람의 심볼 목록도 바로 바뀌게(§ _shared loadState 의 coins 와 같은 것)
  };
}

const YEAR_MS = 366 * 86_400_000;
/** 시각(ms) — 없으면 지금. 잘못됐으면 사유(문자열). 화면에서 고르는 동안 흐른 시간만큼(1분)은 "지금"으로 본다. */
function timeOf(v: unknown, now: number): number | string {
  if (v == null) return now;
  const t = Math.round(Number(v));
  if (!isFinite(t)) return '시각이 올바르지 않습니다';
  if (t < now - 60_000) return '이미 지난 시각입니다';
  if (t > now + YEAR_MS) return '1년 안의 시각만 정할 수 있습니다';
  return Math.max(t, now);
}
const FULL_MSG = `가상 코인은 동시에 ${MAX_COINS}개까지입니다`;

async function act(request: Request, env: Env): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return bad('invalid json');
  }
  const now = Date.now();
  const at = timeOf(body.at, now);
  if (typeof at === 'string') return bad(at);
  const rows = (await coinsStmt(env).all<CoinRow>()).results;

  if (body.action === 'list') {
    // 'CUBE/USDT' · 'cubeusdt' 로 적어도 알아듣는다
    const name = String(body.name ?? '').trim().toUpperCase().replace(/[\s/-]*USDT$/, '');
    if (!/^[A-Z0-9]{2,10}$/.test(name)) return bad('이름은 영문과 숫자 2~10자입니다');
    const symbol = `${name}USDT`;
    if (!isVirtualSymbol(symbol) || (KRW_SYMBOLS as readonly string[]).includes(`${name}KRW`)) return bad('실제 코인과 같은 이름은 쓸 수 없습니다');
    const price = roundVirtual(Number(body.price)); // 호가 단위(유효숫자 4자리)
    if (!(price >= 1e-8 && price <= 1e6)) return bad('상장가는 0.00000001 ~ 1,000,000 USDT 입니다');
    const cur = rows.find((r) => r.id === symbol);
    if (cur) {
      return bad(
        phaseOf(cur, now) === 'delisted' ? '상폐한 코인의 차트 기록을 아직 지우는 중입니다. 다 지워지면 같은 이름을 다시 쓸 수 있습니다' : '이미 있는 코인입니다',
        409,
      );
    }
    if (peakCoins([...rows, { list_at: at, delist_at: null, settle_price: null }], at) > MAX_COINS) return bad(FULL_MSG, 409);
    // last_run = 상장 시각 — 상장 뒤 첫 실행이 그때부터 흐른 시간만큼 시장을 돌린다(§ spot.ts runBotTicks)
    const r = await env.DB.prepare('INSERT OR IGNORE INTO spot_bot_state (id, last_run, ref_price, anchor, list_at, list_price) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(symbol, at, price, price, at, price)
      .run();
    if (r.meta.changes !== 1) return bad('이미 있는 코인입니다', 409);
    console.log(`[coins] 상장 ${symbol} ${price} @ ${new Date(at).toISOString()}`);
    return json(await view(env));
  }

  const symbol = String(body.symbol ?? '');
  const cur = rows.find((r) => r.id === symbol);
  if (!cur) return bad('없는 코인입니다', 404);
  const phase = phaseOf(cur, now);

  if (body.action === 'unlist') {
    const r = await env.DB.prepare('DELETE FROM spot_bot_state WHERE id = ? AND list_at > ? AND settle_price IS NULL').bind(symbol, now).run();
    if (r.meta.changes !== 1) return bad('이미 상장된 코인입니다', 409);
    console.log(`[coins] 상장 취소 ${symbol}`);
    return json(await view(env));
  }

  if (body.action === 'delist') {
    if (phase === 'delisted') return bad('이미 상폐된 코인입니다', 409);
    if (phase === 'scheduled') return bad('아직 상장 전입니다. 상장 예약을 취소하면 됩니다', 409);
    // 상폐를 뒤로 미루는 경우만 자리를 다시 센다 — 비는 자리를 보고 예약한 상장이 있을 수 있다.
    if (cur.delist_at != null && at > cur.delist_at && peakCoins(rows.map((r) => (r === cur ? { ...r, delist_at: at } : r)), now) > MAX_COINS) return bad(FULL_MSG, 409);
    const r = await env.DB.prepare(
      'UPDATE spot_bot_state SET delist_at = ? WHERE id = ? AND settle_price IS NULL AND (list_at IS NULL OR list_at <= ?) AND (delist_at IS NULL OR delist_at > ?)',
    )
      .bind(at, symbol, now, now)
      .run();
    if (r.meta.changes !== 1) return bad('이미 상폐된 코인입니다', 409);
    console.log(`[coins] 상폐 ${symbol} @ ${new Date(at).toISOString()}`);
    if (at <= now) await freezeCoins(env, [symbol], now);
    return json(await view(env));
  }

  if (body.action === 'undelist') {
    if (peakCoins(rows.map((r) => (r === cur ? { ...r, delist_at: null } : r)), now) > MAX_COINS) return bad(`${FULL_MSG}. 이 자리를 보고 예약한 상장부터 취소해 주세요`, 409);
    const r = await env.DB.prepare('UPDATE spot_bot_state SET delist_at = NULL WHERE id = ? AND settle_price IS NULL AND delist_at > ?').bind(symbol, now).run();
    if (r.meta.changes !== 1) return bad('취소할 상폐 예약이 없습니다', 409);
    console.log(`[coins] 상폐 취소 ${symbol}`);
    return json(await view(env));
  }

  return bad('알 수 없는 요청');
}
