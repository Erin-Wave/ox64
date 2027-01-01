import { type Ctx, bad, json, safe, missingEnv, getSession, loadState, isVirtualSymbol } from '../_shared';
import { scanTriggers, accountReads, HEAVY_TICK_FILL_Q } from '../_trading';
import { loadSpotMarket, latestCandlePlan, runMarketMakerWith, type MarketTick } from './spot';

/** GET /api/state — 로그인 사용자의 잔고+포지션+주문
 *
 * ⚠ **`?tick=<pair>` 통합 폴링 모드**(2026-08-14, 무료 플랜 전환): OX 화면은 원래 폴링을 셋 따로 돌렸다 —
 * 호가(1s) · 캔들(1s) · 계정상태(2.5s). 같은 화면을 그리는 데이터인데 왕복만 셋으로 나뉘어 있어서
 * **OX 화면 1인이 시간당 8,640요청**이었고, 무료 플랜의 하루 10만 요청에서 "하루 총 시청 시간 11.4시간"이
 * 천장이 됐다(D1 읽기·쓰기보다 이게 먼저 닿는다). 한 요청으로 합치면 신선도를 1초 그대로 두고도 요청이
 * **1/2.4** 로 줄어 천장이 27시간이 된다.
 * 계정 상태(state)는 매 틱이 아니라 클라가 `&state=1` 을 붙일 때만 실어 보낸다(≈3초에 한 번) — 매번 실으면
 * 요청은 줄어도 계정 읽기가 2.5배로 늘어 읽기 쪽이 손해다.
 *
 * ⚠ 이 핸들러가 `api/spot.ts` 를 import 하는 방향이어야 한다(반대로 spot 이 `_trading` 을 import 하면
 * `_trading → api/spot` 과 순환이 된다 — `_budget.ts` 가 todayKst 를 복사해 둔 것과 같은 이유).
 */
export function onRequestGet({ request, env }: Ctx): Promise<Response> {
  return safe(async () => {
    const envErr = missingEnv(env);
    if (envErr) return bad(envErr, 500);
    const sess = await getSession(request, env);
    if (!sess) return bad('unauthorized', 401);

    const url = new URL(request.url);
    // ⚠ 주문내역 증분 조회(§ loadState ordersSince) — 클라가 가진 마지막 주문 시각. 없으면 전체를 준다
    // (최초 로드·새로고침). 주문 액션(POST /api/order)은 항상 전체를 돌려주므로 어긋나도 곧 복구된다.
    const since = Number(url.searchParams.get('ordersSince')) || undefined;

    const pair = url.searchParams.get('tick');
    if (pair) {
      // 이름 모양만 본다 — 그런 코인이 있는지·열려 있는지는 아래에서 읽는 행이 정한다(§ spot.ts runMarketMakerWith, 행이 없으면 아무것도 안 쓴다).
      if (!isVirtualSymbol(pair)) return bad('알 수 없는 페어');
      const interval = url.searchParams.get('interval') || '1m';
      const bars = Math.min(1000, Math.max(1, Number(url.searchParams.get('bars')) || 2));
      const wantState = url.searchParams.get('state') === '1';
      // ⚠⚠ DB 왕복은 **2번**이다(2026-12-09 — 예전 4~5번): ①읽기 전부를 봇 상태 행과 한 batch 로 — 봇이 쓸 상태 행·이 페어 대기 주문,
      // 차트 마지막 봉들의 테이블 행, (계정 상태를 실으면) 트리거 평가와 응답에 쓸 계정 데이터 ②봇 커밋(재호가 게이트를 통과했을 때만).
      // DB 는 서울이고 함수는 접속한 엣지에서 돌아 왕복 한 번이 50~200ms 라(그날 한국 트래픽이 싱가포르로 가 함수 p50 이 0.28→1.04초),
      // 왕복 수가 곧 폴링 주기였다(§ spot.ts runMarketMakerWith). 미리 읽은 게 낡았으면(봇 커밋이 캔들 테이블을 건드렸다 · 재호가 sweep 이
      // 대기 지정가를 매칭했다 · 커밋이 경합에서 졌다) 그 부분만 예전처럼 다시 읽는다.
      const plan = latestCandlePlan(env, pair, interval, bars);
      const acct = wantState ? accountReads(env, sess.uid, since) : null;
      // 이 폴링이 곧 봇 마켓메이커 클럭이다(예전 /api/spot 폴링이 하던 역할). 봇 실패가 유저 요청을
      // 막으면 안 되지만 조용히 삼키지도 않는다 — 봇이 죽어도 화면은 멀쩡해 보여 원인 추적이 어렵다.
      // 실패하면 아래 셋이 각자 읽는다(예전 경로).
      let tick: MarketTick | undefined;
      try {
        tick = await runMarketMakerWith(env, pair, [...plan.stmts, ...(acct?.stmts ?? [])]);
      } catch (e) {
        console.error(`[ox64] runMarketMaker(${pair}) failed:`, e instanceof Error ? e.message : e);
      }
      const tickCtx = tick?.ctx;
      const pre = tick?.extra ?? null;
      // 상장 전·상폐된 코인(§ _coins.ts) — 시장 없이 계정 상태만. 클라는 그동안 이 폴링을 돌리지 않지만(useSpotPoll), 경계에 걸친 요청과
      // 시계가 어긋난 기기가 여기로 온다. 상폐 직후라면 이 평가가 내 포지션을 정산한다.
      if (tick && !tick.open) {
        const got = acct && pre ? acct.parse(pre.slice(plan.stmts.length)) : null;
        const scan = acct ? await scanTriggers(env, sess.uid, undefined, { q: HEAVY_TICK_FILL_Q }, undefined, { pre: got?.scan }) : null;
        const state = scan ? await loadState(env, sess.uid, scan.prices, since, scan.fresh, got?.head) : null;
        return json({ market: { book: { bids: [], asks: [] }, trades: [] }, candles: [], state, mark: null });
      }
      // ⚠ 봇 틱이 이미 읽은 것을 아래 셋이 그대로 물려받는다(§ spot.ts TickCtx) — 호가창(사다리·테이프·
      // 대기주문) · 차트 마지막 봉(live)과 아직 테이블로 안 넘어간 1분봉(pack) · OX 체결가(ref). 넘기지 않으면 같은 상태 행을 세 번 읽는다.
      const [market, candles, state] = await Promise.all([
        loadSpotMarket(env, sess.uid, pair, tickCtx),
        plan.finish(pre && pre.slice(0, plan.stmts.length), tickCtx, tick?.tablesFresh ?? false),
        // 계정 상태를 실을 때만 트리거 평가도 함께 돈다 = 이 요청이 체결 클럭이 된다.
        // 안 실을 땐 계정 데이터를 한 행도 읽지 않는다.
        // ⚠ 체결 몫(§ _trading FillBudget): 이 요청은 봇 커밋·호가창·캔들까지 하므로 폴링 몫보다 작게, 방금 sweep 이 체결을
        // 냈으면(사다리가 낡아 book 이 null, mark 는 있음) 이번엔 체결하지 않는다 — 둘을 합치면 요청당 쿼리 50 을 넘는다.
        acct
          ? (async () => {
              const got = pre && tick?.accountFresh ? acct.parse(pre.slice(plan.stmts.length)) : null;
              const scan = await scanTriggers(
                env,
                sess.uid,
                tickCtx?.ref != null ? { [pair]: tickCtx.ref } : undefined,
                { q: tickCtx && tickCtx.book === null && tickCtx.mark != null ? 0 : HEAVY_TICK_FILL_Q },
                undefined,
                { pre: got?.scan, books: tickCtx?.book ? { [pair]: tickCtx.book } : undefined },
              );
              // 평가가 아무것도 못 바꿨으면(scan.fresh) 미리 읽은 계정 행·주문내역으로 응답을 만든다 — 왕복 0
              return loadState(env, sess.uid, scan.prices, since, scan.fresh, got?.head);
            })()
          : Promise.resolve(null),
      ]);
      // ⚠ mark = 봇 공정가(반올림된 ref_price). 헤더 현재가·청산가 추정은 이 값을 쓴다 — 캔들 종가(마지막
      // 체결가)는 호가(bid/ask)에 찍히므로 공정가와 반 스프레드쯤 다를 수 있다(§ spot.ts "마지막 체결을 기준가에
      // 맞추지 않는다"). 서버의 강제청산·트리거도 이 값을 보므로 화면과 판정이 어긋나지 않는다.
      // 봇 틱이 실패했거나 sweep 체결로 낡은 경우는 null — 클라는 그때만 봉 종가로 대신한다.
      return json({ market, candles, state, mark: tickCtx?.mark ?? null });
    }

    // 지정가/SL/TP 체결 체크 — 폴링 시점마다 평가(서버에 cron 없음, functions/_trading.ts 참고).
    // 반환된 마크가격을 loadState 에 넘겨 클라가 청산가/평가자산을 서버와 동일 시세로 즉시 계산하게 한다.
    const scan = await scanTriggers(env, sess.uid);
    const state = await loadState(env, sess.uid, scan.prices, since, scan.fresh);
    if (!state) return bad('unauthorized', 401);
    return json(state);
  });
}
