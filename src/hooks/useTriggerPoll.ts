import { useEffect } from 'react';
import { useTradingStore } from '@/store/useTradingStore';
import { useMarketStore } from '@/store/useMarketStore';
import { isVirtualSymbol } from '@/symbols';
import { isOpenCoin } from '@/store/useCoinStore';

const BASE_MS = 2500;
// 가상 코인을 볼 땐 통합 폴링(useSpotPoll)이 3틱(≈3초+왕복)마다 계정 상태를 싣는다 — 그보다 조금 넉넉히 기다린다. 2.5초로 보면
// 그 3초 사이에 매번 끼어들어 같은 상태를 한 번 더 받았다(요청 낭비 + 두 응답의 도착 순서가 뒤집히는 원인, 2026-11-18).
const VIRTUAL_STATE_MS = 4500;

/**
 * 로그인 상태일 때 주기적으로 서버 상태를 재조회한다.
 * 서버(functions/_trading.ts checkTriggers)는 이 폴링(또는 /api/order 호출) 시점에 지정가/SL/TP/조건부
 * 체결 조건을 평가하므로(Pages Functions 는 cron 미지원), 이 훅이 곧 "접속 중 체결 클럭"이다.
 * ⚠ 접속을 끊어도 체결이 멈추지는 않는다 — cron 워커(cron/index.ts)가 매 1분 sweepTriggers() 로 전
 * 유저를 훑어 같은 평가를 돌린다. 이 폴링은 그 주기를 ~1초까지 당겨주는 역할(더 빠른 체결 + 화면 갱신).
 * ⚠ 이 주기가 곧 "지금 보고 있지 않은 심볼(OX 안 볼 때 포함)의 지정가·SL/TP 가 체결되는 최대 지연"이자
 * 내 잔고/포지션/PnL 이 갱신되는 주기다 — 5s 는 "내 지정가가 언제 체결됐지?" 체감이 굼떠 2.5s 로 줄였다.
 * (in-flight 가드로 느린 네트워크에서 요청이 쌓이지 않게 한다.)
 *
 * ⚠ **예전엔 연속(continuous) 무한 조건부가 있으면 이 주기를 1초로 당겼다** — 그 모드가 "평가마다 1회"
 * 실행이라 폴링 주기가 곧 매수 간격이었기 때문. 2026-08-01 에 그 모드의 재실행 간격에 **하한 5초**가
 * 생겨서(functions/_shared.ts MIN_CONTINUOUS_COOLDOWN_MS — 1초 간격이면 주문 하나가 월 D1 쓰기 포함분을
 * 혼자 다 먹는다) 2.5초 폴링이면 하한을 충분히 따라잡는다. 그래서 적응형 분기를 없애고 항상 2.5초다.
 *
 * ⚠⚠ **탭이 숨겨져 있으면 멈춘다**(2026-10-01). 예전엔 백그라운드에서도 2.5초마다 돌아서 탭 하나를 켜 둔 채 다른
 * 일을 하면 하루 최대 3.4만 요청 — 무료 플랜 하루 10만 요청의 1/3 을 혼자 썼다(넘으면 Pages Functions 전체가 실패해
 * **모두의 거래가 멈춘다**). 숨어 있는 동안의 체결은 cron(1분)이 그대로 처리하고, 돌아오는 순간 한 번 즉시 갱신한다.
 */
export function useTriggerPoll() {
  const authed = useTradingStore((s) => s.authed);
  const refresh = useTradingStore((s) => s.refresh);

  useEffect(() => {
    if (!authed) return;
    let inFlight = false;
    const run = async () => {
      if (inFlight || document.hidden) return; // 직전 폴링이 아직 안 끝났으면(중첩 방지)·탭이 숨어 있으면 건너뜀
      // ⚠ OX 를 보고 있으면 통합 폴링(§ useSpotPoll)이 계정 상태도 함께 받아온다 → 여기서 또 요청하면
      // 그게 곧 예전의 "폴링 3개" 로 되돌아간다. 방금 갱신됐으면 이번 차례는 건너뛴다.
      // 상장 전·상폐된 가상 코인은 통합 폴링이 쉬므로(§ useSpotPoll) 실제 코인처럼 여기서 받는다(상폐 정산도 이 폴링이 일으킨다).
      const sym = useMarketStore.getState().symbol;
      const fresh = isVirtualSymbol(sym) && isOpenCoin(sym) ? VIRTUAL_STATE_MS : BASE_MS;
      if (Date.now() - useTradingStore.getState().stateAt < fresh) return;
      inFlight = true;
      try {
        await refresh();
      } finally {
        inFlight = false;
      }
    };
    const t = setInterval(run, BASE_MS);
    const onVisibility = () => {
      if (!document.hidden) void run(); // 돌아오면 숨어 있던 동안의 체결·청산을 바로 보여준다
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [authed, refresh]);
}
