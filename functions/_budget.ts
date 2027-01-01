// ── D1 쓰기 예산 계량기 + 자동 쓰기 차단(서킷 브레이커) ────────────────────────────────
// ⚠⚠ 존재 이유: 2026-08-01 에 7월분 **$47** 이 청구됐다 — 전액 D1 "rows written" 초과분
// (9,700만 행 vs 포함분 5,000만, $1/100만 행). 이 사이트는 Workers Paid($5/월)를 넘기면 안 된다.
// **Cloudflare 에는 D1 지출 상한(hard cap) 기능이 없다** — 예산 알림(Budget alert)은 사후 통보일 뿐이라
// "넘기면 멈춘다"는 방어는 코드에서만 만들 수 있다. 그게 이 파일이다.
//
// ── 계량 지점(딱 두 곳) ────────────────────────────────────────────────────────────────
//   (1) 봇 틱          — `spot.ts marketMakerTick` 이 틱당 ROWS_PER_BOT_TICK
//   (2) **모든 체결**  — `_shared.ts feeAccrualStmts` 가 체결당 ROWS_PER_FILL
// (2)를 `feeAccrualStmts` 에 둔 이유: 그 함수가 **모든 체결 경로가 반드시 지나는 유일한 병목**이다
// (시장가 진입·청산, 지정가 체결, 지정가 청산, SL/TP, 조건부 1회성·반복, 강제청산, OX 호가창 walking —
// 11개 호출 지점 전부). 경로마다 계량을 흩뿌리면 새 경로를 추가할 때 빠뜨리고, 그게 곧 다음 청구서다.
// ⚠ 그래서 조건부 체결 경로에 계량을 **따로 넣으면 이중 계산**이 된다(예전에 그렇게 했다가 정리).
//
// 계량하지 않는 것: 주문 생성/취소/수정, 로그인, 퍼즐, 던전. 전부 사람 손 속도에 묶여 있고 체결 batch 보다
// 훨씬 작다(1~5행). 즉 이 숫자는 **총계가 아니라 "폭주 가능한 몫"** 이고, 정확한 총계는 `npm run d1:budget`.
//
// ── 차단(4단) ──────────────────────────────────────────────────────────────────────────
// **잃는 게 적은 쪽부터** 끊는다:
//   ① 큰 지정가의 재체결   → NIBBLE_BLOCK_DAY_ROWS (주문은 살아있고 나중에 이어서 채워진다)
//   ② `repeating` 조건부  → REPEAT_BLOCK_DAY_ROWS (주문 하나가 쉬는 건 국지적)
//   ③ **새 진입**(시장가·지정가·조건부 주문 접수) → ENTRY_BLOCK_DAY_ROWS (2026-10-17) — 사람이 내는 주문이 하루 쓰기의
//      대부분이라 여기서 멈추지 않으면 상한을 지킬 수 없다. 청산·취소·수정·SL/TP 는 계속 된다(시장도 아직 돈다).
//   ④ 마켓메이커 봇       → BOT_BLOCK_DAY_ROWS    (멈추면 가상 코인 시장이 통째로 선다 = 최후 방어선)
// **청산·강제청산·이미 걸린 지정가/SL/TP/1회성 조건부의 체결은 절대 막지 않는다** — 포지션을 줄이는 길을 DB 비용 때문에
// 막는 건 더 큰 사고다(그 몫은 걸린 주문 수로 묶여 있다). 날짜(UTC — D1 한도 리셋 시각, 한국 09:00)가 바뀌면 자동으로 풀린다.
import type { Env, D1PreparedStatement } from './_shared';

/** ⚠⚠ **무료 플랜 기준이다**(2026-08-14 전환). Paid 와 성격이 완전히 다르다:
 *   Paid — 포함분을 넘기면 **돈이 더 나간다**(100만 행당 $1). 아파도 서비스는 돈다.
 *   Free — 한도를 넘기면 **그 종류의 작업이 실패한다**("further operations of that type will fail with
 *          an error"). 즉 쓰기 한도를 넘기는 순간 봇이 아니라 **거래 자체가 멈춘다**.
 * 그래서 임계값은 "아끼려고"가 아니라 **서비스가 죽지 않게** 잡는다 — 정상 운영치의 몇 배 위, 그러나
 * 한도보다는 확실히 아래. */
export const FREE_DAY_ROW_LIMIT = 100_000; // D1 Free: rows written / day
export const FREE_DAY_READ_LIMIT = 5_000_000; // D1 Free: rows read / day (참고용 — 계량 대상 아님)

/** ⚠⚠ **운영 상한 = 하루 무료 한도의 95%**(2026-10-17). 방침(유저): "월 허용량 = 무료 사용량의 96%, 하루 허용량 = 월 허용량의 3.3%"
 * → 한 달 30일 기준 하루 = 96% × 3.3% × 30 = **하루 한도의 95.04%**(쓰기 95,040행). 무료 한도는 날마다 리셋되고 넘기면 그 종류의
 * 작업이 실패하므로(= 거래가 멈춘다) 이 선 위로 남는 5% 가 마지막 여유다 — 차단선을 이 위로 올리지 말 것.
 * 계량값은 총계의 대부분이지만 전부는 아니다 — 주문 생성·취소·수정, 로그인, 게임은 안 센다(UNMETERED_ALLOWANCE). 10/1 이후
 * 실측 차이(실제 − 계량)는 최대 9천 행이었고 그중 상당수가 유저 체결 테이블의 보존기간 DELETE 였다(2026-10-17 에 그 테이블을 안 쓰게
 * 바꿨다). 그래도 사용량이 클수록 계량 밖 몫도 커지므로 넉넉히 8천을 남긴다. */
export const DAY_TARGET_ROWS = 95_000;
const UNMETERED_ALLOWANCE = 8_000;

/** ⚠ 차단은 **덜 아픈 것부터** 4단이다. 위험한 순서가 아니라 **잃는 게 적은 순서**로 끊는다.
 *  1) nibble — 시장 깊이보다 큰 지정가의 **재**체결. 멈춰도 주문은 살아있고 잠시 뒤 이어서 채워진다.
 *     (개수 제한이 없고 조건이 유지되는 한 영원히 반복되는 경로다 — prod 에서 주문 하나가 하루 3,000건을 체결했다.)
 *  2) repeat — `continuous` 무한 조건부 체결. 주문 하나가 쉬는 건 국지적이다.
 *  3) entry  — 새 진입 주문 접수(order.ts open/limitOpen/conditionalOpen). 청산·취소는 되고 시장도 돈다.
 *  4) bot    — 마켓메이커. 멈추면 가상 코인 시장이 통째로 선다 → **최후 방어선**. 봇 커밋은 보고 있는 사람 1명당
 *              시간당 ~3,600행이라(1초 폴링) 거래가 없어도 시청 시간이 길면 여기까지 온다.
 * 넷 다 날짜(UTC — D1 한도 리셋 시각, 한국 09:00)가 바뀌면 자동으로 풀린다. */
export const NIBBLE_BLOCK_DAY_ROWS = 62_000;
export const REPEAT_BLOCK_DAY_ROWS = 70_000;
export const ENTRY_BLOCK_DAY_ROWS = 80_000;
export const BOT_BLOCK_DAY_ROWS = DAY_TARGET_ROWS - UNMETERED_ALLOWANCE; // 87,000

/** 월 누적은 무료 플랜에선 한도가 아니다(매일 리셋) — `npm run d1:budget` 표시용으로만 남긴다. */
export const MONTHLY_ROW_BUDGET = FREE_DAY_ROW_LIMIT * 31;

// ⚠ 계량 단가 — 각 작업이 D1 에 남기는 행 수의 **보수적(넉넉한) 추정치**다. 정확할 필요는 없고
// "과소평가하지 않는 것"이 중요하다(과소평가하면 차단이 늦게 걸려 돈이 나간다). 근거:
//   봇 틱 7행 = 상태 UPDATE 1 + 캔들 upsert 3(1m/1h/1d) + 봇 수수료 카운터 1 + 이 계량기 1 = 6
//               ⚠ 실측 평균은 6.3 이다 — 캔들 upsert 가 **새 버킷이면 2행**(행 1 + PK 인덱스 1)이라
//               분/시/일이 넘어갈 때 조금 더 든다. 과소평가는 차단을 늦게 걸리게 하므로 7 로 올려 잡는다.
//   체결 20행 = users 1 + positions 1~3 + orders 3 + fee_ledger 3 + 계량기 1
//               (+ OX 는 체결 테이프 1 + 캔들 3 + 기준가 1 + 봇 정산 1 + 재고 2 + 사다리 1)
//               ⚠⚠ **20 아래로 내리지 말 것**(2027-01-01 실측, 24 → 20). 스스로 반복되는 체결 — 큰 지정가 재체결·지정가 청산
//               재체결·반복 조건부 — 이 가상 코인에서 한 건에 **19행**이고, 새 1분의 첫 체결은 1분봉 행이 생겨 +1(정각엔 1시간봉도
//               +1)이다. 그 밖: 가상 새 포지션 20 · 추가 18 · 전량 청산 18 · 뒤집기 29(체결 2건으로 센다), 실제 코인 10~14.
//               운영 평균이 ~17 로 보이는 건 싼 실제 코인 체결이 섞여서다 — 폭주하는 건 비싼 쪽이라 평균에 맞추면 안 된다.
//               ⚠ 체결 테이프는 2026-10-17 부터 **줄 수와 무관하게 1행**이다(유저 프린트도 상태 행 JSON 에 얹는다 —
//               § spot.ts userTapeStmt). 그 전엔 프린트 한 줄이 INSERT 3 + 보존기간 DELETE 3 = 6행이라 줄 수를 따로 셌다.
// ⚠ D1 은 한 문장의 비용을 **"바뀐 행 1 + 갱신된 인덱스 항목 수"** 로 센다(암묵 PK 인덱스도 포함).
// 실측: spot_trades INSERT 3(=1+PK+1), fee_ledger INSERT 4(=1+PK+2), 비인덱스 컬럼 UPDATE 1.
// 그래서 **인덱스를 하나 더 다는 것은 그 테이블 모든 INSERT 비용을 올리는 결정**이다.
// ⚠ 봇 단가는 이제 "틱당"이 아니라 **"커밋당"** 이라 여기 없다 — 버스트는 틱을 몇 개 돌든 상태 행을
// 한 번만 쓴다(§ spot.ts ROWS_PER_BOT_COMMIT). 틱 수와 쓰기가 분리된 게 이번 전환의 핵심이다.
// (위 "봇 틱 7행"은 그 전 시절 기록이다. 2026-11-20 부터 봇 커밋은 1행 + 정각의 1분봉 묶음·1시간봉 2행씩이고, 봇 몫의 계량은
//  쌓인 행이 240 이거나 1,440틱이 지났을 때 한 번에 넘어온다 — spot.ts BOT_ACCRUAL_ROWS/TICKS.)
export const ROWS_PER_FILL = 20;

/** 체결 1건의 계량값 — 프린트 줄 수와 무관하다(위 주석). 인자는 호출부 호환용으로만 남겼다. */
export function rowsForFill(_prints = 0): number {
  return ROWS_PER_FILL;
}

/** 계량기의 "오늘" = **UTC** 날짜(2026-10-01, 예전엔 KST). D1 무료 한도(쓰기 10만/일)는 UTC 자정(한국 09:00)에 리셋되는데
 * 계량기만 한국 자정에 리셋돼서, 00~09시(KST)엔 계량기는 0 부터 다시 세는데 실제 한도는 그날 15시간치가 이미 쌓여
 * 있었다 — 차단선이 최대 1.6배 늦게 걸려 한도를 넘길 수 있었다. 유저에게 보이는 날짜(리필·퍼즐·상자깡)는 그대로 KST.
 * (`_shared` 를 import 하지 않는 이유: `_shared.ts` 가 이 파일의 `meterStmt` 를 써서 런타임 순환이 된다.) */
function meterDay(): string {
  return new Date().toISOString().slice(0, 10);
}

/** 오늘(UTC) 계량값에 rows 를 더하는 문장. ⚠ 반드시 **이미 실행되는 batch 에 얹을 것**(단독 실행 금지) —
 * 계량기가 왕복을 늘리면 계량기 자체가 비용이 된다. 봇 틱 단가 7 = 실제 ~6행 + 이 문장 1행. */
export function meterStmt(env: Env, rows: number): D1PreparedStatement {
  return env.DB.prepare(
    'INSERT INTO usage_meter (day, rows_est) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET rows_est = usage_meter.rows_est + excluded.rows_est',
  ).bind(meterDay(), Math.max(0, Math.round(rows)));
}

// 누적을 매 틱 읽으면 읽기가 틱마다 하나씩 늘어난다(읽기는 싸지만 공짜는 아니다) — isolate 안에서 짧게
// 캐시한다. Workers isolate 는 재사용되므로 실질적으로 isolate 당 분당 1회 조회가 된다.
// ⚠ 차단이 걸린 뒤엔 캐시를 길게 잡는다(그 날/달엔 어차피 안 풀린다) — 차단 상태에서 조회를 계속하는 게
// 제일 무의미하다. 캐시가 최대 60초 낡을 수 있어 차단이 그만큼 늦게 걸리지만, 60초분(수백 행)은 무해하다.
let cache: { at: number; day: number } | null = null;
const CACHE_MS = 60_000;
const CACHE_MS_BLOCKED = 10 * 60_000;

/** 오늘(UTC) 자동 쓰기 누적 추정치.
 * ⚠ 실패하면 0 을 돌려준다 — **계량기 고장이 시장을 멈추면 안 된다**(테이블 미생성 등으로 조회가 깨졌을 때
 * 봇이 통째로 서는 게 더 큰 사고다. 그 경우는 `npm run d1:budget` 월 점검이 잡는다).
 *
 * ⚠ **오늘 한 행만 읽는다**(2026-08-20). 예전엔 `WHERE day LIKE '2026-08%'` 로 이번 달 전체를 SUM 해서
 * 월 누적까지 한 번에 구했는데, 그 월 누적을 **차단 판정에 쓰지 않는다**(무료 플랜의 한도는 일 단위라
 * 월선은 표시용으로만 남겼다 — MONTHLY_ROW_BUDGET 주석). 대가는 조회 하나가 **그 달의 날짜 수만큼**
 * 행을 읽는 것이었다: 월말이면 31행, prod 실측 평균 19행 × 하루 1,026회 = **하루 1.99만 행**을 "쓰지도
 * 않는 숫자"에 썼다. 오늘 행 하나(PK 조회 1행)면 판정에 필요한 값이 전부 나온다.
 * 월 누적이 필요한 곳(budgetStatus)은 호출 빈도가 낮으니 거기서 따로 읽는다. */
export async function meterRows(env: Env): Promise<{ day: number }> {
  const now = Date.now();
  const blocked = cache && cache.day >= NIBBLE_BLOCK_DAY_ROWS;
  if (cache && now - cache.at < (blocked ? CACHE_MS_BLOCKED : CACHE_MS)) return { day: cache.day };
  const today = meterDay();
  try {
    const row = await env.DB.prepare('SELECT rows_est FROM usage_meter WHERE day = ?')
      .bind(today)
      .first<{ rows_est: number }>();
    cache = { at: now, day: row?.rows_est ?? 0 };
    // 차단이 걸렸으면 로그를 남긴다 — 조용한 후퇴라 로그가 없으면 "봇이 왜 멈췄지?" 를 알 방법이 없다
    // (`cd cron && npx wrangler tail` 또는 Pages 로그로 확인). 캐시 갱신 시에만 찍어 매 호출 도배를 막는다.
    if (cache.day >= NIBBLE_BLOCK_DAY_ROWS) {
      console.log(
        `[budget] 자동 쓰기 차단 — 오늘 ${cache.day} 행 / 무료 한도 ${FREE_DAY_ROW_LIMIT}` +
          ` (재체결 ${NIBBLE_BLOCK_DAY_ROWS} · 반복조건부 ${REPEAT_BLOCK_DAY_ROWS} · 새 진입 ${ENTRY_BLOCK_DAY_ROWS} · 봇 ${BOT_BLOCK_DAY_ROWS})`,
      );
    }
  } catch (e) {
    // 계량기가 고장 나면 차단이 꺼진다(봇·반복 주문이 멈추는 것보다 낫다) — 대신 **반드시 남긴다**(조용히 꺼지면 아무도 모른다).
    console.error('[budget] 계량기 조회 실패 — 이번 분은 차단 없이 진행:', e instanceof Error ? e.message : e);
    cache = { at: now, day: 0 };
  }
  return { day: cache.day };
}

/** 오늘 계량값을 읽는 문장 — **다른 읽기와 한 batch 로 묶을 때** 쓴다(cron, § spot.ts runMarketMakerBursts).
 * 결과는 `primeMeter` 로 넘겨 캐시를 채운다. ⚠ D1 호출 하나가 isolate CPU ~0.45ms 라(2026-10-01 실측) 무료 플랜
 * 10ms 안에서 따로 왕복할 여유가 없다. */
export function meterReadStmt(env: Env): D1PreparedStatement {
  return env.DB.prepare('SELECT rows_est FROM usage_meter WHERE day = ?').bind(meterDay());
}
/** batch 로 미리 읽은 오늘 계량값을 캐시에 넣는다 — 이후 `autoWritesBlocked` 는 D1 을 다시 읽지 않는다. */
export function primeMeter(rowsEst: number | null | undefined): void {
  cache = { at: Date.now(), day: rowsEst ?? 0 };
}
/** 다음 `autoWritesBlocked` 가 D1 을 읽게 되나(캐시가 없거나 낡았다) — 그렇다면 호출자가 `meterReadStmt` 를 자기 읽기 batch 에
 * 얹어 왕복 하나를 아낀다(§ spot.ts runMarketMakerWith — 새 isolate 의 첫 폴링, 그 뒤엔 분마다 한 번). */
export function meterStale(): boolean {
  if (!cache) return true;
  const blocked = cache.day >= NIBBLE_BLOCK_DAY_ROWS;
  return Date.now() - cache.at >= (blocked ? CACHE_MS_BLOCKED : CACHE_MS);
}

type BlockKind = 'nibble' | 'repeat' | 'entry' | 'bot';
const BLOCK_AT: Record<BlockKind, number> = {
  nibble: NIBBLE_BLOCK_DAY_ROWS,
  repeat: REPEAT_BLOCK_DAY_ROWS,
  entry: ENTRY_BLOCK_DAY_ROWS,
  bot: BOT_BLOCK_DAY_ROWS,
};

/** 이 자동 경로를 지금 돌려도 되는가. `kind` 는 **잃는 게 적은 순서**로 끊긴다(위 BLOCK_AT):
 *  - `'nibble'` = 시장 깊이보다 큰 지정가의 재체결(가장 먼저 — 주문은 살아있고 나중에 이어서 채워진다)
 *  - `'repeat'` = `repeating` 조건부 체결(개수 제한이 없어 N배로 늘어난다)
 *  - `'entry'`  = 새 진입 주문 접수(order.ts — 이것만 유저에게 이유를 알린다, 나머지는 조용한 후퇴)
 *  - `'bot'`    = 마켓메이커 봇(최후 방어선 — 멈추면 가상 코인 시장이 통째로 선다)
 * true 면 그 작업을 **그냥 하지 않는다**(날짜가 바뀌면 자동 해제). */
export async function autoWritesBlocked(env: Env, kind: BlockKind): Promise<boolean> {
  const { day } = await meterRows(env);
  return day >= BLOCK_AT[kind];
}

/** 계량기 현황(운영 점검용). */
export async function budgetStatus(env: Env): Promise<{
  day: string;
  dayRows: number;
  monthRows: number;
  monthBudget: number;
  dayBudget: number;
  nibbleBlocked: boolean;
  repeatBlocked: boolean;
  entryBlocked: boolean;
  botBlocked: boolean;
}> {
  const { day } = await meterRows(env);
  // 월 누적은 여기서만 필요하다(운영 점검용) — 뜨거운 경로인 meterRows 에서 빼낸 이유는 그 주석 참고.
  const month =
    (
      await env.DB.prepare('SELECT COALESCE(SUM(rows_est),0) AS m FROM usage_meter WHERE day LIKE ?')
        .bind(`${meterDay().slice(0, 7)}%`)
        .first<{ m: number }>()
    )?.m ?? 0;
  return {
    day: meterDay(),
    dayRows: day,
    monthRows: month,
    monthBudget: MONTHLY_ROW_BUDGET,
    dayBudget: FREE_DAY_ROW_LIMIT,
    nibbleBlocked: day >= NIBBLE_BLOCK_DAY_ROWS,
    repeatBlocked: day >= REPEAT_BLOCK_DAY_ROWS,
    entryBlocked: day >= ENTRY_BLOCK_DAY_ROWS,
    botBlocked: day >= BOT_BLOCK_DAY_ROWS,
  };
}
