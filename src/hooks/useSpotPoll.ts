import { useEffect } from 'react';
import { useMarketStore } from '@/store/useMarketStore';
import { useTradingStore } from '@/store/useTradingStore';
import { isVirtualSymbol } from '@/symbols';
import { useCoinPhase } from '@/components/Listing';

/**
 * 가상 코인을 보고 있을 때만 1초마다 **통합 폴링**(§ useTradingStore.spotTick)을 돌린다 —
 * 호가·체결·캔들을, 그리고 3틱에 한 번은 계정 상태(잔고·포지션·주문)까지 **한 요청**으로 받는다.
 * ⚠ 예전엔 이 셋이 각자 폴링해서(호가 1s + 캔들 1s + 계정 2.5s) OX 화면 1인이 시간당 8,640요청이었고,
 * 그게 무료 플랜(하루 10만 요청)에서 "하루 총 시청 시간 11.4시간"이라는 천장을 만들었다 — 신선도는
 * 그대로 두고 요청만 1/2.4 로 줄인 것이다(§6 D1 예산).
 * 항상 폴링하지 않고 실제로 그 심볼을 보고 있을 때만 요청을 보낸다.
 * ⚠ 이 폴링이 곧 봇 마켓메이커(runMarketMaker)를 구동하는 클럭이기도 하다 — 주기를 짧게(3s→1.5s→1s)
 * 잡아 호가/체결/기준가가 자주 갱신되고 크로스되는 유저 물량이 그만큼 빨리 체결된다(체결 딜레이 감소).
 * 봇 재호가 게이트(BOT_TICK_MIN/MAX_MS=0.45~1.1s)와 맞물려, OX 를 보고 있으면 사실상 매 폴링(1s)마다
 * 재호가+대기 지정가 sweep 이 돌아 지정가가 ~1초 안에 체결된다.
 *
 * ⚠⚠ **탭이 백그라운드면 폴링을 멈춘다**(2026-08-01, D1 예산 — CLAUDE.md §6). 이 폴링은 "호가창을
 * 보여주는 것"과 "봇 클럭"을 겸하는데, 보이지 않는 탭에서는 앞쪽이 **순수한 낭비**다: 화면을 아무도 안
 * 보는데 초당 한 번씩 봇 틱(≈7행)을 돌려 하루 60만 행을 쓴다. 배경 탭을 하루 열어두는 것만으로 봇 쓰기가
 * 3배가 되어 일일 차단선(BOT_BLOCK_DAY_ROWS)에 닿을 수 있었다.
 * 멈춰도 잃는 게 없다 — 시장은 cron(매 1분 24틱)이 계속 굴리고, 대기 지정가 체결도 cron 의
 * sweepRestingOxPendings/sweepTriggers 가 그대로 처리한다(= 탭을 아예 닫아둔 것과 동일한 동작).
 * 돌아오면 즉시 1회 폴링해 호가창을 최신으로 맞춘다.
 */
/** 요청 시작 간격. 응답이 이보다 늦으면 다음 요청은 끝나자마자 나간다(§ 아래 effect — 주기 = max(이 값, 응답 시간)). */
const POLL_MS = 1000;

export function useSpotPoll() {
  const symbol = useMarketStore((s) => s.symbol);
  const interval = useMarketStore((s) => s.interval);
  const authed = useTradingStore((s) => s.authed);
  const spotTick = useTradingStore((s) => s.spotTick);
  const spotClear = useTradingStore((s) => s.spotClear);
  // 상장 전(카운트다운 중)·상폐 뒤엔 폴링하지 않는다 — 시장이 없고 요청만 나간다. 시각이 되면 useCoinPhase 가 다시 그려 여기서 시작하거나 멈춘다.
  const phase = useCoinPhase(symbol);
  const active = authed && isVirtualSymbol(symbol) && (phase === 'live' || phase === 'closing');

  useEffect(() => {
    if (!active) return;
    // ⚠ 폴링 대상은 "지금 보고 있는 가상 코인" 이다 — 심볼을 안 넘기면 어느 코인을 보든 첫 번째
    // 가상 코인의 호가창이 그려진다(가상 코인이 둘 이상이면 바로 티가 난다).
    spotClear(); // 이전 코인의 호가/체결이 잠깐 남아 보이지 않게
    // ⚠⚠ 다음 요청은 **직전 요청이 끝난 뒤** 예약한다 — 시작 간격 POLL_MS, 응답이 그보다 늦으면 끝나자마자(2026-12-09).
    // 예전엔 `setInterval(1초)` + "직전 요청이 아직 안 끝났으면 건너뜀"이라 응답이 1.04초면 다음 차례(1초)를 통째로 건너뛰고
    // 2초에야 다시 나갔다 — 갱신 주기가 응답 시간을 **다음 정수 초로 올린 값**(1.04초 → 2초, 2.1초 → 3초)이 됐다. 그날 한국
    // 요청이 홍콩 대신 싱가포르 엣지로 가 응답 중앙값이 0.28 → 1.04초가 되자 호가·체결이 "2~3초 주기"로 굼떴다(제보, 운영 분석).
    // 지금은 주기 = max(POLL_MS, 응답 시간)이다. 요청은 여전히 한 번에 하나(겹치면 요청 수만 늘고 응답 순서가 뒤섞인다).
    let timer: number | undefined;
    let running = false; // 탭이 보이는 동안만 true
    let inFlight = false;
    let lastStart = 0;
    const run = () => {
      timer = undefined;
      if (!running || inFlight) return;
      inFlight = true;
      lastStart = Date.now();
      void spotTick(symbol, interval).finally(() => {
        inFlight = false;
        schedule();
      });
    };
    const schedule = () => {
      if (!running || inFlight || timer !== undefined) return;
      timer = window.setTimeout(run, Math.max(0, lastStart + POLL_MS - Date.now()));
    };
    const start = () => {
      if (running) return;
      running = true;
      // 돌아온 직후 한 번은 즉시(호가창이 낡은 채로 1초 기다리지 않게) — 숨기 전에 보낸 요청이 아직 안 끝났으면 끝나는 대로
      lastStart = 0;
      if (!inFlight) run();
    };
    const stop = () => {
      running = false;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    const onVisibility = () => (document.visibilityState === 'visible' ? start() : stop());
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      stop();
      // 가상 코인을 떠날 때도 비운다 — 안 비우면 실제 코인을 보는 동안 옛 호가·체결이 스토어에 남아, 돌아왔을 때 첫 렌더가 그걸
      // "지금 코인의 체결"로 읽었다(§ useTradeTape)
      spotClear();
    };
  }, [active, symbol, interval, spotTick, spotClear]);
}
