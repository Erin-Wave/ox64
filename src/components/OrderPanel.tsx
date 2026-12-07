import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { tradeHotkeyAllowed, CLOSE_ON_SCREEN_EVENT } from '@/hotkeys';
import { useIsDesktop } from '@/hooks/useIsDesktop';
import TradeToasts from '@/components/TradeToasts';
import { useMarketStore, selectLastPrice, precisionOf } from '@/store/useMarketStore';
import { useSettingsStore } from '@/store/useSettingsStore';
import { useTradingStore } from '@/store/useTradingStore';
import { fmtMoney, fmtMoneyShort, fmtNumInput, unfmtNum, fmtFeeRate, fmtQtyShort, fmtQty, fmtPct } from '@/format';
import { baseOf, isVirtualSymbol, quoteOf, USDT_KRW } from '@/symbols';
import { ListingCountdownText, useListing } from '@/components/Listing';
import { confirmFarLimit } from '@/limitGuard';
import type { Side } from '@/types';

type Tab = 'market' | 'limit' | 'conditional';
type Unit = 'coin' | 'usdt';
type TriggerDir = 'above' | 'below';
type RepeatMode = 'continuous' | 'rearm';

/** ⚠ `continuous` 무한 조건부의 재실행 간격 하한(서버 functions/_shared.ts MIN_CONTINUOUS_COOLDOWN_MS 와
 * 같은 값). 예전엔 0(=평가마다 ≈1초)이 가능했는데 그러면 주문 하나가 D1 월 쓰기 포함분을 혼자 다 먹어
 * 실제로 초과 요금이 청구됐다(CLAUDE.md §6). 서버가 어차피 하한으로 올려 저장하므로 화면도 같은 값을
 * 보여줘야 "설정한 대로 안 돈다"는 혼란이 없다. */
const MIN_COOLDOWN_SEC = 5;

/** 레버리지 상한 — 서버 검증(functions/api/order.ts `leverage <= 250`)과 **같은 값**이어야 한다.
 * 슬라이더만 올리면 서버가 "레버리지 1~250" 으로 거부하고, 서버만 올리면 화면에서 못 고른다. */
const MAX_LEVERAGE = 250;

/** 레버리지 빠른 선택 — 1~250 슬라이더는 폰에서 한 칸이 1px 남짓이라 20x 같은 값을 정확히 맞추기 어려웠다(2026-11-18). */
const LEVERAGE_PRESETS = [1, 5, 10, 20, 50, 100, 125, 250];
/** 비중 빠른 선택(가용 기준 %) */
const PCT_PRESETS = [10, 25, 50, 75, 100];

/** 대기 주문 상한 — 서버(functions/api/order.ts `MAX_OPEN_ORDERS`)와 같은 값. 분할 지정가의 자동 분할 수가 남은 자리까지만 간다. */
const MAX_OPEN = 20;
/** 분할 지정가 자동 분할 수 — **서버 autoRangeCount 와 같은 식**(미리보기용, 실제 결정은 서버가 남은 자리를 보고 한다).
 * 다리 간격 ≥ max(호가 단위, 가격의 0.1%) → `범위 ÷ 간격 + 1`건, 상한은 남은 대기 주문 자리. */
const RANGE_STEP_FRAC = 0.001;
function autoSplitCount(start: number, end: number, tick: number, slots: number): number {
  const step = Math.max(tick, Math.min(start, end) * RANGE_STEP_FRAC);
  const n = step > 0 ? Math.floor(Math.abs(end - start) / step + 1e-9) + 1 : 1;
  return Math.max(1, Math.min(MAX_OPEN, slots, n));
}
/** 분할 간격 표시 — 유효숫자 6자리(나눗셈 먼지만 턴다). */
const trimStep = (n: number) => String(Number(n.toPrecision(6)));

/** 주문 패널 (OKX 스타일). 체결가는 서버가 결정.
 * Easy 모드: 시장가만. Standard 모드: 시장가 + 지정가 + SL/TP.
 *
 * `mobileBarSlot` — 모바일에서 롱/숏 버튼을 그릴 자리(App 이 화면 맨 아래, 스크롤 영역 **밖**에 둔다). 주면 패널 안의 롱/숏은
 * 모바일에서 숨고 그 자리에 바가 그려진다(§ 아래 mobileBar). 예전엔 버튼이 세로 스택(차트 → 호가 → 주문 폼 → 포지션)의 주문 폼
 * 끝에 있어서, 차트를 보다 주문하려면 매번 아래로 내렸다 다시 올려야 했다(제보, 2026-12-07). */
export default function OrderPanel({ mobileBarSlot = null }: { mobileBarSlot?: HTMLElement | null }) {
  const symbol = useMarketStore((s) => s.symbol);
  const lastPrice = useMarketStore(selectLastPrice);
  const chartClickPrice = useMarketStore((s) => s.chartClickPrice);
  const chartClickNonce = useMarketStore((s) => s.chartClickNonce);
  const priceTarget = useMarketStore((s) => s.priceTarget);
  const setPriceTarget = useMarketStore((s) => s.setPriceTarget);
  const tradingMode = useSettingsStore((s) => s.tradingMode);
  const openMarket = useTradingStore((s) => s.openMarket);
  const limitOpen = useTradingStore((s) => s.limitOpen);
  const limitRange = useTradingStore((s) => s.limitRange);
  const conditionalOpen = useTradingStore((s) => s.conditionalOpen);
  const balance = useTradingStore((s) => s.balance);
  const krwBalance = useTradingStore((s) => s.krwBalance);
  const error = useTradingStore((s) => s.error);
  const notice = useTradingStore((s) => s.notice);
  const desktop = useIsDesktop(); // 메시지 자리 — PC 인라인 / 모바일 토스트(아래)
  const positions = useTradingStore((s) => s.positions);
  const markPrices = useTradingStore((s) => s.markPrices);
  const feeRate = useTradingStore((s) => s.feeRate);
  const vipTier = useTradingStore((s) => s.vipTier);

  const [tab, setTab] = useState<Tab>('market');
  // ⚠ 입력칸의 raw 문자열(현재 unit 기준)이 진실원본 — 코인 수량은 sizeCoin 으로 파생한다. 예전엔 코인 수량을
  // 상태로 두고 USDT 표시를 (코인×가격)으로 매번 재계산했는데, 그 왕복(coin→toFixed(6)→usdt)에서 정밀도가
  // 깨져 USDT 로 입력하면 타이핑이 엉뚱한 값으로 튀었다(예: BTC 에 "1 USDT" → 0.98 로 표시). 이제 입력칸엔
  // 사용자가 친 값을 그대로 두고 sizeCoin 만 파생하므로 USDT 입력이 정상 동작한다.
  const [amtInput, setAmtInput] = useState('1');
  const [unit, setUnit] = useState<Unit>('coin');
  const [pct, setPct] = useState(0); // 수량 슬라이더(가용 잔고*레버리지 대비 비중, 0~100)
  const [leverage, setLeverage] = useState(10);
  const [limitPrice, setLimitPrice] = useState('');
  // 분할 지정가 — 시작가~끝가 사이에 총 수량을 균등 분배해 한 번에 건다(서버 action 'limitRange'). ⚠ 분할 수는 입력받지 않는다 —
  // 유저는 시작가·끝가·수량만 넣고, 분할 수는 범위에서 자동으로 정해진다(§ autoSplitCount, 결정은 서버).
  const [split, setSplit] = useState(false);
  const [rangeStart, setRangeStart] = useState('');
  const [rangeEnd, setRangeEnd] = useState('');
  // 차트·호가 클릭 가격을 받을 지정가 칸(분할이면 시작가/끝가 중 마지막으로 누른 칸).
  const [limitField, setLimitField] = useState<'start' | 'end'>('start');
  const [triggerPrice, setTriggerPrice] = useState(''); // 조건부 주문 트리거 가격
  const [triggerDir, setTriggerDir] = useState<TriggerDir>('above'); // 이 가격 이상/이하가 되면 시장가 진입
  // 무한(반복) 조건부 — 체결돼도 주문이 사라지지 않는다. 기본 'continuous' 는 조건이 참인 **동안 계속**
  // 실행(최소 5초 간격)이고, 'rearm' 은 가격이 되돌아왔다 다시 트리거될 때만 1회씩 실행한다.
  const [repeating, setRepeating] = useState(false);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>('continuous');
  const [rearmPrice, setRearmPrice] = useState(''); // (rearm) 비우면 트리거 가격에서 재무장
  const [cooldownSec, setCooldownSec] = useState(''); // (continuous) 비우면 하한(MIN_COOLDOWN_SEC)
  const [maxFills, setMaxFills] = useState(''); // 비우면 무제한
  const [useSlTp, setUseSlTp] = useState(false);
  const [stopLoss, setStopLoss] = useState('');
  const [takeProfit, setTakeProfit] = useState('');

  const standard = tradingMode === 'standard';
  const effectiveTab: Tab = standard ? tab : 'market';
  // 이 심볼에 이미 보유 중인 포지션이 있으면 그 레버리지로 고정한다(서버도 물타기 시 기존
  // 레버리지를 그대로 쓰므로, 슬라이더가 다른 값을 보여주면 실제 체결과 화면이 어긋나 보임).
  const existingPosition = positions.find((p) => p.symbol === symbol);

  useEffect(() => {
    if (existingPosition) setLeverage(existingPosition.leverage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existingPosition?.leverage]);

  // ⚠⚠ 심볼이 바뀌면 이전 코인 기준으로 넣은 **가격 입력을 비운다**(2026-10-01). BTC 에서 넣은 60,000 지정가·트리거가가
  // OX(≈1) 화면에 그대로 남아, 매수 지정가는 즉시 시장가처럼 체결되고 "이하" 조건부는 그 자리에서 발동했다. 재무장가·SL/TP 도
  // 같은 이유로 비운다. 지금 지정가·조건부 탭이면 새 심볼의 현재가로 바로 채운다(없으면 아래 효과가 시세가 들어오는 대로 채운다).
  // ⚠ **수량과 비중(슬라이더)은 그대로 둔다** — 코인을 바꿀 때마다 수량이 비워져 다시 쳐야 했다(제보, 2026-10-01). Easy 모드는 그
  // 비중으로 새 코인 수량을 정한다. 단 금액 단위(USDT/원)로 넣은 값은 **결제통화가 바뀌면**(원 ↔ USDT) 숫자의 뜻이 ~1,400배
  // 달라지므로(BTC/KRW 의 1,000,000원이 BTC/USDT 에서 1,000,000 USDT 가 된다) 환율로 같은 금액으로 바꾼다 — 환율을 모르면 비운다.
  const prevSymbolRef = useRef(symbol);
  useEffect(() => {
    const prev = prevSymbolRef.current;
    if (prev === symbol) return;
    prevSymbolRef.current = symbol;
    const fill = lastPrice ? String(lastPrice) : '';
    setLimitPrice(effectiveTab === 'limit' ? fill : '');
    setRangeStart(effectiveTab === 'limit' && split ? fill : '');
    setRangeEnd('');
    setTriggerPrice(effectiveTab === 'conditional' ? fill : '');
    setRearmPrice('');
    setRepeating(false); // 무한 반복도 끈다 — 새 코인에서 조건이 즉시 참이면 5초마다 계속 사들인다
    setStopLoss('');
    setTakeProfit('');
    const toQuote = quoteOf(symbol);
    if (unit !== 'coin' && quoteOf(prev) !== toQuote) {
      const rate = useMarketStore.getState().prices[USDT_KRW];
      const amt = Number(amtInput);
      if (rate && amt > 0) setAmtInput(trimNum(toQuote === 'KRW' ? amt * rate : amt / rate, toQuote === 'KRW' ? 0 : 2));
      else if (amt > 0) setAmtInput('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol]);

  // 지정가/조건부 탭을 처음 열 때 현재가로 기본값 채움 — ⚠ (심볼, 탭)마다 **한 번만**(2026-10-01). 예전엔 시세가 틱마다
  // 바뀔 때마다 "비어 있으면 채움"이 돌아서, 칸을 지우고 1초만 머뭇거려도 현재가가 다시 들어오고 이어 친 숫자가 그 뒤에 붙었다
  // (1.0436 뒤에 5 → 1.04365 같은 엉뚱한 지정가).
  const autoFilledRef = useRef('');
  useEffect(() => {
    if (!lastPrice || (effectiveTab !== 'limit' && effectiveTab !== 'conditional')) return;
    const key = `${symbol}|${effectiveTab}`;
    if (autoFilledRef.current === key) return;
    autoFilledRef.current = key;
    if (effectiveTab === 'limit' && !limitPrice) setLimitPrice(String(lastPrice));
    if (effectiveTab === 'conditional' && !triggerPrice) setTriggerPrice(String(lastPrice));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveTab, lastPrice, symbol]);

  // 차트/호가창 클릭 → 그 가격을 지정가 입력에 채운다. ⚠ 예전엔 클릭만 해도 지정가 탭으로 강제
  // 전환해서, 시장가로 주문하려다 무심코 차트를 클릭하면 시장가 주문이 지정가로 걸리던 버그가 있었다.
  // 이제 이미 지정가 탭일 때만 값을 채운다(시장가 탭에서의 클릭은 조회일 뿐 주문 유형을 바꾸지 않음).
  // priceTarget 이 '' 이 아니면 다른 입력칸(포지션의 청산 지정가)이 클릭을 가져간 상태다 — 여기선 무시.
  useEffect(() => {
    if (chartClickNonce === 0 || chartClickPrice == null || !standard) return;
    if (priceTarget !== '') return;
    if (tab === 'limit') {
      if (!split) setLimitPrice(String(chartClickPrice));
      else if (limitField === 'end') setRangeEnd(String(chartClickPrice));
      else {
        // 시작가를 찍으면 다음 클릭은 끝가로 — 차트에서 두 번 찍어 범위를 잡는다.
        setRangeStart(String(chartClickPrice));
        setLimitField('end');
      }
    } else if (tab === 'conditional') setTriggerPrice(String(chartClickPrice));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chartClickNonce]);

  const coin = baseOf(symbol);
  // 결제통화 — 원화 심볼은 **원화 지갑**으로 거래한다(증거금·수수료·가용 전부 원). 금액 표기 단위도 이것.
  const quote = quoteOf(symbol);
  const quoteDigits = quote === 'KRW' ? 0 : 2; // 금액 입력칸 소수 자릿수(원은 정수)
  // 분할 지정가 — 다리들의 평균가(균등 분배라 명목가 = 총 수량 × 평균가). 둘 중 하나만 있으면 그 값.
  const startNum = Number(rangeStart) || 0;
  const endNum = Number(rangeEnd) || 0;
  const pendingCount = useTradingStore((s) => s.pendingOrders.length);
  const precisions = useMarketStore((s) => s.precisions);
  const virtual = isVirtualSymbol(symbol);
  const listing = useListing(symbol); // 상장 예정 코인이면 주문을 막는다(§ submit)
  const tickDp = precisionOf(precisions, symbol); // 이 코인의 호가 소수 자릿수(실제 코인은 바이낸스 tickSize, 가상은 가격에서 파생)
  // 남은 대기 주문 자리 — 보유 포지션이 있으면 반대 주문 다리 하나가 청산 줄 + 진입 줄로 쪼개질 수 있어 1자리 남긴다(서버와 같은 규칙).
  const slots = MAX_OPEN - pendingCount - (positions.some((p) => p.symbol === symbol) ? 1 : 0);
  const countNum = startNum > 0 && endNum > 0 && slots > 0 ? autoSplitCount(startNum, endNum, 10 ** -tickDp, slots) : 0;
  const splitOn = effectiveTab === 'limit' && split;
  const rangeAvg = startNum > 0 && endNum > 0 ? (startNum + endNum) / 2 : startNum || endNum;
  const refPrice =
    effectiveTab === 'limit'
      ? (split ? rangeAvg : Number(limitPrice)) || lastPrice
      : effectiveTab === 'conditional'
        ? Number(triggerPrice) || lastPrice
        : lastPrice;

  // 주문에 쓰는 코인 수량(진실원본은 입력칸 문자열 amtInput). USDT 단위면 현재 기준가로 나눠 코인으로 환산.
  const amtNum = Number(amtInput || 0);
  const sizeCoin = unit === 'coin' ? amtNum : refPrice ? amtNum / refPrice : 0;

  // ⚠ SL/TP 칸은 Standard 모드에서만 보인다 — Easy 모드에서 숨겨진 옛 값이 주문에 실리면 안 된다(2026-10-01).
  const parseSlTp = () => ({
    stopLoss: standard && useSlTp && stopLoss ? Number(stopLoss) : null,
    takeProfit: standard && useSlTp && takeProfit ? Number(takeProfit) : null,
  });

  // ⚠ 앞 주문이 처리 중이어도(`busy`) 버리지 않는다 — 스토어가 줄을 세워 차례로 보낸다(§ useTradingStore enqueue).
  // 예전엔 여기서 `busy` 면 return 해서 F9·버튼 연타가 두세 번에 한 번씩 씹혔다. 인자는 **지금** 값으로 만든다.
  const submit = (side: Side) => {
    if (listing.pending) return; // 상장 전(§ components/Listing.tsx) — 서버도 거부한다. F9/F10 도 여기서 멈춘다
    const sz = orderSize; // ⚠ Easy 모드는 슬라이더 비중에서 바로(§ orderSize)
    if (!sz || sz <= 0) return;
    if (effectiveTab === 'conditional') {
      const tpx = Number(triggerPrice);
      if (!tpx || tpx <= 0) return;
      conditionalOpen({
        symbol,
        side,
        size: sz,
        leverage,
        triggerPrice: tpx,
        triggerDir,
        repeating,
        // 무한일 때만 의미가 있는 값들. 비워두면 간격=하한(5초)·재무장가=트리거가·횟수 무제한.
        repeatMode,
        rearmPrice: repeating && repeatMode === 'rearm' && rearmPrice ? Number(rearmPrice) : null,
        cooldownSec: repeating && repeatMode === 'continuous' && cooldownSec ? Number(cooldownSec) : MIN_COOLDOWN_SEC,
        maxFills: repeating && maxFills ? Number(maxFills) : null,
      });
      return;
    }
    const { stopLoss: sl, takeProfit: tp } = parseSlTp();
    // ⚠ 현재가와 2배 넘게 벗어난 지정가는 확인을 받는다(§ limitGuard — 자릿수를 잘못 친 가격 방지). 취소하면 아무것도 안 나간다.
    const dir = side === 'long' ? 'buy' : 'sell';
    if (splitOn) {
      if (!(startNum > 0) || !(endNum > 0)) return;
      if (!confirmFarLimit([startNum, endNum], dir, lastPrice, tickDp, quote)) return;
      limitRange({ symbol, side, size: sz, leverage, startPrice: startNum, endPrice: endNum, tickDp: virtual ? undefined : tickDp, stopLoss: sl, takeProfit: tp });
      return;
    }
    if (effectiveTab === 'limit') {
      const lp = Number(limitPrice);
      if (!lp || lp <= 0) return;
      if (!confirmFarLimit([lp], dir, lastPrice, tickDp, quote)) return;
      limitOpen({ symbol, side, size: sz, leverage, limitPrice: lp, stopLoss: sl, takeProfit: tp });
    } else {
      openMarket({ symbol, side, size: sz, leverage, stopLoss: sl, takeProfit: tp });
    }
  };

  // ⌨️ F9 = 롱·Buy / F10 = 숏·Sell — 버튼을 누른 것과 **똑같이**(같은 submit — 탭·수량·레버리지·SL/TP 그대로).
  // **연타하면 누른 횟수만큼** 주문이 나간다(앞 주문이 처리 중이면 그 뒤에 줄을 선다 — § submit). 입력칸에 커서가
  // 있어도 동작한다(수량을 치고 바로 누르는 용도). ⚠ 꾹 누르고 있는 건 한 번이다(키 반복 무시 — 실수로 수십 건 방지).
  // ⚠ 리스너는 한 번만 달고 최신 submit 은 ref 로 읽는다(렌더마다 새 클로저라 그대로 쓰면 옛 입력값으로 주문된다).
  // ⚠ OrderPanel 이 화면에 두 번 마운트되면 주문이 두 번 나간다 — 지금은 App.tsx 에 하나뿐이다.
  const submitRef = useRef(submit);
  submitRef.current = submit;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'F9' && e.key !== 'F10') return;
      if (!tradeHotkeyAllowed(e)) return; // 모달이 떠 있거나 조합키면 주문하지 않는다(§ hotkeys.ts)
      e.preventDefault(); // F10 은 일부 브라우저(윈도우 파이어폭스 등)에서 메뉴 막대를 연다
      if (e.repeat) return;
      submitRef.current(e.key === 'F9' ? 'long' : 'short');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);


  // 크로스 마진 가용 증거금 = 여유잔고 + 전 포지션 미실현손익(서버 markPrices 기준 — 서버 가용 판정과
  // 동일 시세). 이익 중이면 그 미실현이익까지 새 주문에 쓸 수 있고, 손실 중이면 가용이 줄어든다.
  // ⚠ 지갑별 크로스 — 이 심볼과 **같은 통화**의 잔고·포지션만 담보다(서버 unrealizedTotal(…, quote) 와 같은 식).
  const available = Math.max(
    0,
    (quote === 'KRW' ? krwBalance : balance) +
      positions.reduce((a, p) => {
        if (quoteOf(p.symbol) !== quote) return a;
        const mark = markPrices[p.symbol];
        if (mark == null) return a;
        return a + (mark - p.entryPrice) * p.size * (p.side === 'long' ? 1 : -1);
      }, 0),
  );

  // 가용 증거금 기준 수량 설정(fraction = 증거금으로 쓸 가용 비율, 0~1).
  // SAFETY: 슬라이더 100% 그대로 계산하면 toFixed 반올림/서버 fetch 시점 가격차로
  // 증거금이 가용을 살짝 넘어 주문이 거부되는 경우가 있어 0.1% 여유를 둔다.
  // ⚠ 서버 가드는 `증거금 + 수수료 <= 가용` 이므로 수수료도 넣고 역산해야 한다. 명목가 1 당 드는 돈은
  // (1/leverage + feeRate) 이므로 명목가 = 가용 / (1/leverage + feeRate). 수수료를 빼먹으면 고배율에서
  // 슬라이더 100% 가 그대로 거부된다(200배면 수수료가 증거금의 ~6% 라 0.1% 여유로는 못 덮는다).
  const SAFETY = 0.999;
  // 주문에 실제로 쓰는 코인 수량. ⚠ Easy 모드엔 수량 칸이 없으므로 **슬라이더 비중에서만** 정한다(2026-10-01) — 예전엔 숨은
  // 입력칸 값(기본 1 코인, 또는 Standard 에서 친 값)이 그대로 나가서 0% 인데도 주문이 들어갔다. 0% 면 주문하지 않는다.
  const orderSize = standard
    ? sizeCoin
    : pct > 0 && refPrice
      ? (available * (pct / 100) * SAFETY) / (1 / leverage + feeRate) / refPrice
      : 0;
  const notional = refPrice ? refPrice * orderSize : 0;
  const margin = notional / leverage;
  // 진입 수수료 = 명목가 × VIP 수수료율(서버가 체결 시 실제로 떼는 값과 같은 식). 청산할 때 한 번 더 든다.
  const fee = notional * feeRate;
  // Number() 로 뒷자리 0 을 떨군다(55000000.000000 → 55000000). 코인은 최대 6자리, USDT 는 2자리로 표기.
  // ⚠ 1e21 이상은 toFixed/String 이 지수 표기("1e+21")를 돌려줘 입력칸이 사람이 읽을 수 없게 된다
  // (싼 코인+고배율+거대 잔고면 슬라이더 100% 가 실제로 이 영역에 들어간다) → Intl 로 전체 자릿수 전개.
  const trimNum = (n: number, d: number) => {
    if (!(n > 0)) return '0';
    if (n >= 1e21) return n.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 0 });
    return String(Number(n.toFixed(d)));
  };
  const applyPct = (fraction: number) => {
    if (!refPrice) return;
    const costPerNotional = 1 / leverage + feeRate;
    const szCoin = (available * fraction * SAFETY) / costPerNotional / refPrice; // 코인 수량
    // 슬라이더는 현재 unit 에 맞는 값으로 입력칸에 채운다(USDT 모드면 명목가로).
    setAmtInput(unit === 'coin' ? trimNum(szCoin, 6) : trimNum(szCoin * refPrice, quoteDigits));
  };

  // 입력칸 표시값(콤마 포함) — amtInput 을 그대로 보여준다(왕복 재계산 안 함 → USDT 입력이 안 깨진다).
  const displaySize = fmtNumInput(amtInput);
  // 수량을 직접 치면 비중(%)도 그 수량에 맞춘다 — 예전엔 슬라이더가 마지막으로 끈 자리(또는 0%)에 머물러 "0% 인데 주문이 나간다"처럼
  // 보였다. 가용을 넘으면 100 을 넘는 값으로 둬서 라벨이 빨갛게 넘친 걸 보여준다(슬라이더는 끝에 붙는다).
  const pctOfAmount = (raw: string, u: Unit): number => {
    const n = Number(raw);
    if (!(n > 0) || !refPrice || !(available > 0)) return 0;
    const coins = u === 'coin' ? n : n / refPrice;
    return Math.round(((coins * refPrice * (1 / leverage + feeRate)) / (available * SAFETY)) * 100);
  };
  const onSizeInput = (v: string) => {
    const raw = unfmtNum(v);
    setAmtInput(raw);
    setPct(pctOfAmount(raw, unit));
  };
  const pickPct = (v: number) => {
    setPct(v);
    applyPct(v / 100);
  };
  // 레버리지를 바꾸면 같은 수량의 증거금이 달라진다 — Standard 는 수량이 진실원본이라 비중 표시를 다시 맞춘다(Easy 는 비중이 진실원본)
  useEffect(() => {
    if (standard && amtInput) setPct(pctOfAmount(amtInput, unit));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leverage]);
  // 단위 전환 시 입력칸 값을 새 단위로 1회 환산한다(현재 수량 유지). 가격이 없으면 값만 유지.
  const toggleUnit = () => {
    const next: Unit = unit === 'coin' ? 'usdt' : 'coin';
    if (refPrice && amtNum > 0) {
      const converted = unit === 'coin' ? amtNum * refPrice : amtNum / refPrice;
      setAmtInput(next === 'usdt' ? trimNum(converted, quoteDigits) : trimNum(converted, 6));
    }
    setUnit(next);
  };

  // ── 모바일 아래 거래 바(§ mobileBarSlot) ──────────────────────────────────────────────────────────────
  // 바만 보고도 **무엇이 나갈지** 알 수 있어야 한다(수량을 위에서 크게 쳐 둔 걸 잊고 누르면 사고) — 주문 유형·수량·레버리지를 한 줄로.
  // 그 줄을 누르면 주문 폼으로 스크롤한다(수량·레버리지를 바꾸러 가는 길). 이 심볼에 포지션이 있으면 손익과 "청산"(= F8, 포지션 패널의
  // 그 행 청산 버튼과 같은 동작 — 입력해 둔 청산 수량·지정가 그대로)도 같은 줄에 둔다(포지션 패널은 스택 맨 아래라 더 멀다).
  const panelRef = useRef<HTMLDivElement>(null);
  const useBar = !desktop && mobileBarSlot != null;
  const typeLabel =
    effectiveTab === 'market'
      ? '시장가'
      : effectiveTab === 'limit'
        ? splitOn
          ? `분할 ${countNum > 0 ? `${countNum}건` : '—'}`
          : `지정가 ${limitPrice ? fmtNumInput(limitPrice) : '—'}`
        : `조건부 ${triggerDir === 'above' ? '≥' : '≤'} ${triggerPrice ? fmtNumInput(triggerPrice) : '—'}${repeating ? ' ∞' : ''}`;
  const sizeLabel = standard ? `${amtInput ? displaySize : '0'} ${unit === 'coin' ? coin : quote}` : `가용 ${pct}%`;
  const slTpOn = standard && useSlTp && (stopLoss !== '' || takeProfit !== '');
  const heldHere = positions.filter((p) => p.symbol === symbol);
  const heldPnl =
    heldHere.length > 0 && lastPrice != null
      ? heldHere.reduce((a, p) => a + (lastPrice - p.entryPrice) * p.size * (p.side === 'long' ? 1 : -1), 0)
      : null;
  const heldMargin = heldHere.reduce((a, p) => a + (p.entryPrice * p.size) / p.leverage, 0);
  const heldRoe = heldPnl != null && heldMargin > 0 ? (heldPnl / heldMargin) * 100 : null;
  const longBtn = (cls: string) => (
    <button
      onClick={() => submit('long')}
      title="단축키 F9 (연타하면 누른 횟수만큼 주문)"
      className={`rounded-md bg-up text-sm font-bold text-white transition hover:brightness-110 active:brightness-95 ${cls}`}
    >
      롱 · Buy <span className="ml-1 hidden text-[10px] font-semibold opacity-70 md:inline">F9</span>
    </button>
  );
  const shortBtn = (cls: string) => (
    <button
      onClick={() => submit('short')}
      title="단축키 F10 (연타하면 누른 횟수만큼 주문)"
      className={`rounded-md bg-down text-sm font-bold text-white transition hover:brightness-110 active:brightness-95 ${cls}`}
    >
      숏 · Sell <span className="ml-1 hidden text-[10px] font-semibold opacity-70 md:inline">F10</span>
    </button>
  );
  const listingBox = (cls: string) => (
    <div className={`rounded-md border border-border bg-panel2 text-center text-sm font-bold text-muted ${cls}`}>
      상장까지 <ListingCountdownText symbol={symbol} className="text-text" />
      <div className="mt-0.5 text-[10px] font-normal">상장 후 주문할 수 있습니다</div>
    </div>
  );
  const mobileBar = useBar
    ? createPortal(
        <div className="border-t border-border bg-panel px-2.5 pb-2 pt-1.5">
          <div className="mb-1.5 flex items-center gap-2 text-[11px] leading-none">
            <button
              type="button"
              onClick={() => panelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
              className="flex min-w-0 flex-1 items-center gap-1 py-1 text-left text-muted"
              title="눌러서 주문 설정(수량·레버리지)으로 이동"
            >
              <span className="truncate">
                <span className="font-semibold text-text">{typeLabel}</span>
                {' · '}
                <span className={orderSize > 0 ? 'text-text' : 'text-down'}>{sizeLabel}</span>
                {' · '}
                {leverage}x{slTpOn ? ' · SL/TP' : ''}
              </span>
              <span className="shrink-0 text-[10px]">설정 ▴</span>
            </button>
            {heldHere.length > 0 && (
              <>
                <span
                  className={`shrink-0 font-semibold ${heldPnl == null ? 'text-muted' : heldPnl >= 0 ? 'text-up' : 'text-down'}`}
                  title={heldPnl != null ? `미실현 ${fmtMoney(heldPnl, quote)} ${quote}` : undefined}
                >
                  {heldHere[0].side === 'long' ? '롱' : '숏'}{' '}
                  {heldPnl == null ? '—' : `${heldPnl >= 0 ? '+' : ''}${fmtMoneyShort(heldPnl, quote, 7)}`}
                  {heldRoe != null && <span className="ml-0.5 font-normal">({heldRoe >= 0 ? '+' : ''}{fmtPct(heldRoe)}%)</span>}
                </span>
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new Event(CLOSE_ON_SCREEN_EVENT))}
                  className="shrink-0 rounded border border-border bg-panel2 px-2 py-1 font-semibold text-text active:brightness-90"
                  title={standard ? '포지션 탭에 입력해 둔 청산 수량·지정가로 청산(비어 있으면 전량 시장가)' : '전량 시장가 청산'}
                >
                  청산
                </button>
              </>
            )}
          </div>
          {listing.pending ? (
            listingBox('py-1.5')
          ) : (
            <div className="grid grid-cols-2 gap-2">
              {longBtn('py-2.5')}
              {shortBtn('py-2.5')}
            </div>
          )}
        </div>,
        mobileBarSlot,
      )
    : null;

  return (
    <div ref={panelRef} className="flex h-full scroll-mt-1 flex-col gap-2 p-2.5">
      {mobileBar}
      {/* 주문 타입 탭 */}
      {standard ? (
        <div className="flex gap-1 rounded-md bg-panel2 p-1 text-xs">
          <button
            onClick={() => setTab('market')}
            className={`flex-1 rounded py-1 text-center font-semibold transition ${
              effectiveTab === 'market' ? 'bg-elevated text-text' : 'text-muted hover:text-text'
            }`}
          >
            시장가
          </button>
          <button
            onClick={() => setTab('limit')}
            className={`flex-1 rounded py-1 text-center font-semibold transition ${
              effectiveTab === 'limit' ? 'bg-elevated text-text' : 'text-muted hover:text-text'
            }`}
          >
            지정가
          </button>
          <button
            onClick={() => setTab('conditional')}
            className={`flex-1 rounded py-1 text-center font-semibold transition ${
              effectiveTab === 'conditional' ? 'bg-elevated text-text' : 'text-muted hover:text-text'
            }`}
          >
            조건부
          </button>
        </div>
      ) : (
        <div className="flex gap-1 rounded-md bg-panel2 p-1 text-xs">
          <span className="flex-1 rounded bg-elevated py-1 text-center font-semibold text-text">시장가</span>
        </div>
      )}

      {/* 지정가 */}
      {effectiveTab === 'limit' && (
        <div>
          <div className="mb-1 flex items-center justify-between">
            <label className="text-xs text-muted">{split ? '분할 지정가 (범위)' : '지정가'}</label>
            <label
              className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted"
              title="시작가~끝가 사이를 같은 간격으로 나눠 지정가 여러 개를 한 번에 겁니다(총 수량은 균등 분배)"
            >
              <input
                type="checkbox"
                checked={split}
                onChange={(e) => {
                  const on = e.target.checked;
                  setSplit(on);
                  // 켤 때 시작가는 지금 지정가(없으면 현재가)로 채워 둔다 — 끝가만 정하면 된다(다음 차트 클릭도 끝가로).
                  const start = rangeStart || limitPrice || (lastPrice ? String(lastPrice) : '');
                  if (on && !rangeStart) setRangeStart(start);
                  setLimitField(on && start ? 'end' : 'start');
                }}
                className="accent-up"
              />
              분할 주문
            </label>
          </div>
          {!split ? (
            <div className="flex items-center rounded-md bg-panel2 ring-1 ring-border focus-within:ring-elevated">
              <input
                value={fmtNumInput(limitPrice)}
                onChange={(e) => setLimitPrice(unfmtNum(e.target.value))}
                onFocus={() => setPriceTarget('')} // 차트 클릭 가격을 이 칸으로 되돌린다
                inputMode="decimal"
                className="w-full bg-transparent px-3 py-1.5 text-sm font-semibold text-text outline-none"
              />
              <span className="px-3 text-xs text-muted">{quote}</span>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-2">
                {(['start', 'end'] as const).map((f) => (
                  <div key={f}>
                    <label className="mb-0.5 block text-[10px] text-muted">{f === 'start' ? '시작가' : '끝가'}</label>
                    <div
                      className={`flex items-center rounded-md bg-panel2 ring-1 focus-within:ring-elevated ${
                        limitField === f ? 'ring-accent/60' : 'ring-border'
                      }`}
                    >
                      <input
                        value={fmtNumInput(f === 'start' ? rangeStart : rangeEnd)}
                        onChange={(e) => (f === 'start' ? setRangeStart : setRangeEnd)(unfmtNum(e.target.value))}
                        onFocus={() => {
                          setPriceTarget(''); // 차트 클릭 가격을 이 칸으로
                          setLimitField(f);
                        }}
                        inputMode="decimal"
                        placeholder={f === 'start' ? '시작가' : '끝가'}
                        className="w-full min-w-0 bg-transparent px-2.5 py-1.5 text-sm font-semibold text-text outline-none placeholder:text-muted"
                      />
                    </div>
                  </div>
                ))}
              </div>
              <p className="mt-1.5 truncate text-[10px] text-muted" title="분할 수는 시작가·끝가 범위로 자동으로 정해집니다(다리 간격은 가격의 0.1% 또는 호가 단위 이상, 남은 대기 주문 자리까지)">
                {startNum > 0 && endNum > 0 ? (
                  slots < 1 ? (
                    <span className="text-down">대기 주문 자리가 없습니다 (최대 {MAX_OPEN}개)</span>
                  ) : (
                    <>
                      자동 <span className="font-semibold text-text">{countNum}건</span>
                      {` × ${orderSize > 0 ? fmtQtyShort(orderSize / countNum, 9) : '—'} ${coin}`}
                      {countNum > 1 && ` · 간격 ${fmtNumInput(trimStep(Math.abs(endNum - startNum) / (countNum - 1)))}`}
                    </>
                  )
                ) : (
                  '시작가·끝가·수량만 넣으면 분할 수는 자동으로 정해집니다'
                )}
              </p>
            </>
          )}
        </div>
      )}

      {/* 조건부(스탑) — 트리거 방향(이상/이하) + 트리거 가격. 넘어서면 시장가로 진입한다. */}
      {effectiveTab === 'conditional' && (
        <div>
          <label className="mb-1 block text-xs text-muted">트리거 조건</label>
          <div className="mb-1.5 flex gap-1 rounded-md bg-panel2 p-1 text-xs">
            <button
              onClick={() => setTriggerDir('above')}
              className={`flex-1 rounded py-1 text-center font-semibold transition ${
                triggerDir === 'above' ? 'bg-elevated text-up' : 'text-muted hover:text-text'
              }`}
            >
              가격 이상 ≥
            </button>
            <button
              onClick={() => setTriggerDir('below')}
              className={`flex-1 rounded py-1 text-center font-semibold transition ${
                triggerDir === 'below' ? 'bg-elevated text-down' : 'text-muted hover:text-text'
              }`}
            >
              가격 이하 ≤
            </button>
          </div>
          <div className="flex items-center rounded-md bg-panel2 ring-1 ring-border focus-within:ring-elevated">
            <input
              value={fmtNumInput(triggerPrice)}
              onChange={(e) => setTriggerPrice(unfmtNum(e.target.value))}
              onFocus={() => setPriceTarget('')} // 차트 클릭 가격을 이 칸으로 되돌린다
              inputMode="decimal"
              placeholder="트리거 가격"
              className="w-full bg-transparent px-3 py-1.5 text-sm font-semibold text-text outline-none placeholder:text-muted"
            />
            <span className="px-3 text-xs text-muted">{quote}</span>
          </div>
          {/* 무한(반복) 조건부 — 체결돼도 주문이 남아 재무장 후 다시 트리거될 때마다 실행 */}
          <label className="mt-2 flex cursor-pointer items-center gap-2 text-xs text-muted">
            <input type="checkbox" checked={repeating} onChange={(e) => setRepeating(e.target.checked)} className="accent-up" />
            <span>
              무한 반복 <span className="text-[10px]">(트리거될 때마다 실행)</span>
            </span>
          </label>
          {repeating && (
            <>
              {/* 반복 방식 — 연속(조건 참인 동안 계속) / 되돌아올 때만(재무장) */}
              <div className="mt-1.5 flex gap-1 rounded-md bg-panel2 p-1 text-[11px]">
                <button
                  onClick={() => setRepeatMode('continuous')}
                  title="트리거 조건을 만족하는 동안 계속 진입합니다(앱을 켜두면 약 1초마다, 닫아두면 서버 cron 이 1분마다 평가)"
                  className={`flex-1 rounded py-1 text-center font-semibold transition ${
                    repeatMode === 'continuous' ? 'bg-elevated text-accent' : 'text-muted hover:text-text'
                  }`}
                >
                  조건 만족 중 계속
                </button>
                <button
                  onClick={() => setRepeatMode('rearm')}
                  title="한 번 실행하면 쉬고, 가격이 되돌아왔다 다시 트리거될 때 1회씩 실행합니다"
                  className={`flex-1 rounded py-1 text-center font-semibold transition ${
                    repeatMode === 'rearm' ? 'bg-elevated text-accent' : 'text-muted hover:text-text'
                  }`}
                >
                  되돌아올 때마다 1회
                </button>
              </div>
              <div className="mt-1.5 grid grid-cols-2 gap-2">
                {repeatMode === 'continuous' ? (
                  <div>
                    <label className="mb-1 block text-[10px] text-muted">재실행 간격 (초)</label>
                    <div className="flex items-center rounded-md bg-panel2 ring-1 ring-border focus-within:ring-elevated">
                      <input
                        value={fmtNumInput(cooldownSec)}
                        onChange={(e) => setCooldownSec(unfmtNum(e.target.value))}
                        inputMode="decimal"
                        placeholder={`${MIN_COOLDOWN_SEC} (최소)`}
                        title={`다음 실행까지 최소 몇 초를 쉴지. 최소 ${MIN_COOLDOWN_SEC}초이며, 비우면 ${MIN_COOLDOWN_SEC}초로 설정됩니다(더 짧게 두면 DB 쓰기 비용이 감당할 수 없이 커집니다)`}
                        className="w-full bg-transparent px-2.5 py-1.5 text-xs font-semibold text-text outline-none placeholder:text-muted"
                      />
                    </div>
                  </div>
                ) : (
                  <div>
                    <label className="mb-1 block text-[10px] text-muted">재무장 가격 (선택)</label>
                    <div className="flex items-center rounded-md bg-panel2 ring-1 ring-border focus-within:ring-elevated">
                      <input
                        value={fmtNumInput(rearmPrice)}
                        onChange={(e) => setRearmPrice(unfmtNum(e.target.value))}
                        inputMode="decimal"
                        placeholder={triggerPrice ? fmtNumInput(triggerPrice) : '트리거 가격'}
                        title={`가격이 이 값 ${triggerDir === 'below' ? '이상으로 올라야' : '이하로 내려야'} 다시 무장됩니다(비우면 트리거 가격)`}
                        className="w-full bg-transparent px-2.5 py-1.5 text-xs font-semibold text-text outline-none placeholder:text-muted"
                      />
                    </div>
                  </div>
                )}
                <div>
                  <label className="mb-1 block text-[10px] text-muted">최대 실행 횟수 (선택)</label>
                  <div className="flex items-center rounded-md bg-panel2 ring-1 ring-border focus-within:ring-elevated">
                    <input
                      value={fmtNumInput(maxFills)}
                      onChange={(e) => setMaxFills(unfmtNum(e.target.value))}
                      inputMode="numeric"
                      placeholder="무제한"
                      title="이 횟수만큼 실행하면 주문이 자동으로 사라집니다(비우면 무제한)"
                      className="w-full bg-transparent px-2.5 py-1.5 text-xs font-semibold text-text outline-none placeholder:text-muted"
                    />
                  </div>
                </div>
              </div>
            </>
          )}
          <p className="mt-1 text-[10px] leading-tight text-muted">
            현재가가 트리거 가격 {triggerDir === 'above' ? '이상' : '이하'}이 되면 <span className="text-text">시장가</span>로 진입합니다.
            물량이 부족해 일부만 체결되면 나머지는 조건이 계속 살아있습니다.
          </p>
          {repeating && repeatMode === 'continuous' && (
            <p className="mt-1 rounded bg-downDim p-1.5 text-[10px] leading-tight text-muted">
              현재가가 트리거 가격 {triggerDir === 'above' ? '이상' : '이하'}
              <span className="text-text">인 동안 계속</span>{' '}
              {`${fmtNumInput(String(Math.max(MIN_COOLDOWN_SEC, Number(cooldownSec) || 0)))}초마다`} 같은 수량으로 진입합니다
              (최소 {MIN_COOLDOWN_SEC}초).
              <span className="text-down">
                {' '}
                ⚠ 스스로 멈추지 않습니다 — 조건이 계속 만족되면 잔고가 바닥날 때까지 사들이고, 매번 증거금·수수료가
                나갑니다. 브레이크는 위 <span className="font-semibold">재실행 간격</span>·
                <span className="font-semibold">최대 실행 횟수</span>뿐입니다(주문은 조건부 탭에서 언제든 수정·취소 가능).
              </span>
            </p>
          )}
          {repeating && repeatMode === 'rearm' && (
            <p className="mt-1 rounded bg-panel2 p-1.5 text-[10px] leading-tight text-muted">
              한 번 실행되면 <span className="text-text">재무장 대기</span> 상태가 되고, 현재가가{' '}
              <span className="text-text">
                {rearmPrice ? fmtNumInput(rearmPrice) : triggerPrice ? fmtNumInput(triggerPrice) : '트리거 가격'}
                {triggerDir === 'below' ? ' 이상' : ' 이하'}
              </span>
              으로 돌아오면 다시 무장돼, 그 다음 트리거 때 같은 수량으로 또 진입합니다.
              <span className="text-down"> ⚠ 실행할 때마다 증거금·수수료가 나갑니다.</span>
            </p>
          )}
          {repeating && (
            <p className="mt-1 text-[10px] leading-tight text-muted">
              ※ <span className="text-text">앱을 완전히 닫아둬도</span> 서버가 계속 조건을 평가합니다(지정가·SL/TP 와 동일).
              단 평가 주기는 앱을 켜뒀을 때 약 1초, 닫아뒀을 때 약 1분(1분마다 몰아서 여러 번)입니다.
            </p>
          )}
        </div>
      )}

      {/* 레버리지 — 보유 포지션이 있으면 그 레버리지로 고정(청산 전까지 변경 불가) */}
      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className="text-xs text-muted">
            레버리지{' '}
            <span
              className="text-[10px] text-muted"
              title="원웨이 모드 — 한 코인엔 한 방향 포지션만 둡니다. 롱을 들고 숏을 주문하면 롱부터 줄이고, 다 닫은 뒤 남는 수량만 숏으로 엽니다(헷지 모드는 지원하지 않습니다)."
            >
              · 크로스 · 원웨이
            </span>
            {existingPosition && <span className="ml-1 text-[10px] text-accent">(포지션 보유 중 고정)</span>}
          </span>
          {/* − / + 로 1x 씩(슬라이더로는 한 칸을 맞추기 어렵다) */}
          <span className="flex shrink-0 items-center gap-0.5">
            <button
              onClick={() => setLeverage((l) => Math.max(1, l - 1))}
              disabled={!!existingPosition || leverage <= 1}
              aria-label="레버리지 1 낮추기"
              className="rounded px-1.5 text-sm leading-5 text-muted transition hover:bg-panel2 hover:text-text disabled:opacity-30"
            >
              −
            </button>
            <span className="rounded bg-panel2 px-2 py-0.5 text-xs font-bold tabular-nums text-accent">크로스 {leverage}x</span>
            <button
              onClick={() => setLeverage((l) => Math.min(MAX_LEVERAGE, l + 1))}
              disabled={!!existingPosition || leverage >= MAX_LEVERAGE}
              aria-label="레버리지 1 높이기"
              className="rounded px-1.5 text-sm leading-5 text-muted transition hover:bg-panel2 hover:text-text disabled:opacity-30"
            >
              +
            </button>
          </span>
        </div>
        <input
          type="range"
          min={1}
          max={MAX_LEVERAGE}
          value={leverage}
          disabled={!!existingPosition}
          onChange={(e) => setLeverage(Number(e.target.value))}
          className="w-full accent-up disabled:opacity-40"
        />
        <div className="mt-1 grid grid-cols-8 gap-0.5">
          {LEVERAGE_PRESETS.map((v) => (
            <button
              key={v}
              onClick={() => setLeverage(v)}
              disabled={!!existingPosition}
              className={`rounded py-0.5 text-[10px] font-semibold tabular-nums transition disabled:opacity-40 ${
                leverage === v ? 'bg-elevated text-accent' : 'bg-panel2 text-muted hover:text-text'
              }`}
            >
              {v}x
            </button>
          ))}
        </div>
      </div>

      {/* 수량 */}
      <div>
        {standard && (
          <>
            <label className="mb-1 block text-xs text-muted">수량</label>
            <div className="flex items-center rounded-md bg-panel2 ring-1 ring-border focus-within:ring-elevated">
              <input
                value={displaySize}
                onChange={(e) => onSizeInput(e.target.value)}
                inputMode="decimal"
                className="w-full bg-transparent px-3 py-1.5 text-sm font-semibold text-text outline-none"
              />
              <button
                onClick={toggleUnit}
                disabled={!refPrice}
                title="단위 전환"
                className="mr-1 rounded px-2 py-1 text-xs font-semibold text-muted transition hover:bg-elevated hover:text-text disabled:opacity-40"
              >
                {unit === 'coin' ? coin : quote} ⇄
              </button>
            </div>
          </>
        )}
        <div className={standard ? 'mt-1.5' : ''}>
          <div className="mb-1 flex items-center justify-between">
            <span className="text-[10px] text-muted">비중(가용 기준)</span>
            <span
              className={`rounded bg-panel2 px-2 py-0.5 text-[11px] font-bold tabular-nums ${pct > 100 ? 'text-down' : 'text-accent'}`}
              title={pct > 100 ? '가용 증거금보다 많은 수량입니다 — 이대로면 증거금 부족으로 거부되거나 일부만 체결됩니다' : undefined}
            >
              {pct > 100 ? '100%+' : `${pct}%`}
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={100}
            value={Math.min(100, pct)}
            disabled={!refPrice}
            onChange={(e) => pickPct(Number(e.target.value))}
            className="w-full accent-up disabled:opacity-40"
          />
          <div className="mt-1 grid grid-cols-5 gap-0.5">
            {PCT_PRESETS.map((v) => (
              <button
                key={v}
                onClick={() => pickPct(v)}
                disabled={!refPrice}
                className={`rounded py-0.5 text-[10px] font-semibold tabular-nums transition disabled:opacity-40 ${
                  pct === v ? 'bg-elevated text-accent' : 'bg-panel2 text-muted hover:text-text'
                }`}
              >
                {v}%
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* SL / TP (Standard 전용, 조건부 주문 제외 — 조건부는 진입만 예약) */}
      {standard && effectiveTab !== 'conditional' && (
        <div>
          <label className="mb-1 flex cursor-pointer items-center gap-2 text-xs text-muted">
            <input
              type="checkbox"
              checked={useSlTp}
              onChange={(e) => setUseSlTp(e.target.checked)}
              className="accent-up"
            />
            손절(SL) / 익절(TP) 설정
          </label>
          {useSlTp && (
            <div className="grid grid-cols-2 gap-2">
              <div className="flex items-center rounded-md bg-panel2 ring-1 ring-border focus-within:ring-elevated">
                <input
                  value={fmtNumInput(stopLoss)}
                  onChange={(e) => setStopLoss(unfmtNum(e.target.value))}
                  inputMode="decimal"
                  placeholder="손절가"
                  className="w-full bg-transparent px-2.5 py-1.5 text-xs font-semibold text-text outline-none placeholder:text-muted"
                />
              </div>
              <div className="flex items-center rounded-md bg-panel2 ring-1 ring-border focus-within:ring-elevated">
                <input
                  value={fmtNumInput(takeProfit)}
                  onChange={(e) => setTakeProfit(unfmtNum(e.target.value))}
                  inputMode="decimal"
                  placeholder="익절가"
                  className="w-full bg-transparent px-2.5 py-1.5 text-xs font-semibold text-text outline-none placeholder:text-muted"
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* 정보 */}
      <div className="space-y-0.5 rounded-md bg-panel2 p-2 text-xs">
        {/* ⚠ 금액은 전부 fmtUsdShort — 고배율 대량 주문이면 명목가가 1e20 을 넘어 이 좁은 칸을 부순다.
            정확한 값은 title 툴팁으로 남긴다(§format.fmtUsdShort). */}
        {existingPosition && (
          // 원웨이 — 반대 방향 주문은 이 포지션부터 줄인다(서버 넷팅, functions/_shared planRealEntry). 무엇이 일어날지 미리 보이게.
          <div
            className="flex justify-between gap-2"
            title={`원웨이 모드 — ${existingPosition.side === 'long' ? '숏' : '롱'} 주문은 이 포지션부터 줄이고(증거금 불필요), 다 닫은 뒤 남는 수량만 새로 엽니다`}
          >
            <span className="shrink-0 text-muted">보유 (원웨이)</span>
            <span className={`truncate ${existingPosition.side === 'long' ? 'text-up' : 'text-down'}`}>
              {existingPosition.side === 'long' ? '롱' : '숏'}{' '}
              <span title={fmtQty(existingPosition.size)}>{fmtQtyShort(existingPosition.size, 9)}</span> {coin}
              <span className="ml-1 text-[10px] text-muted">· {existingPosition.side === 'long' ? '숏' : '롱'}은 청산부터</span>
            </span>
          </div>
        )}
        <div className="flex justify-between gap-2">
          <span className="shrink-0 text-muted">가용 (크로스)</span>
          <span className="truncate text-text" title={`${fmtMoney(available, quote)} ${quote}`}>
            {fmtMoneyShort(available, quote, 9)} {quote}
          </span>
        </div>
        <div className="flex justify-between gap-2">
          <span className="shrink-0 text-muted">명목가</span>
          <span className="truncate text-text" title={notional ? `${fmtMoney(notional, quote)} ${quote}` : undefined}>
            {notional ? fmtMoneyShort(notional, quote, 9) : '—'} {quote}
          </span>
        </div>
        <div className="flex justify-between gap-2">
          <span className="shrink-0 text-muted">증거금</span>
          <span
            className={`truncate ${margin + fee > available ? 'text-down' : 'text-text'}`}
            title={margin ? `${fmtMoney(margin, quote)} ${quote}` : undefined}
          >
            {margin ? fmtMoneyShort(margin, quote, 9) : '—'} {quote}
          </span>
        </div>
        <div className="flex justify-between gap-2">
          <span className="shrink-0 text-muted">
            수수료 <span className="text-[10px] text-muted">VIP{vipTier} · {fmtFeeRate(feeRate)}%</span>
          </span>
          <span className="truncate text-text" title={fee ? `${fmtMoney(fee, quote)} ${quote}` : undefined}>
            {fee ? fmtMoneyShort(fee, quote, 9) : '—'} {quote}
          </span>
        </div>
      </div>

      {/* 메시지 — PC 는 버튼 위 인라인(버튼이 패널 바닥에 붙어 있어 안 밀린다), 모바일은 토스트(끼워 넣으면 롱/숏 버튼이 밀려 오탭) */}
      {desktop ? (
        <>
          {error && <p className="rounded-md bg-downDim px-2.5 py-1.5 text-xs text-down">{error}</p>}
          {notice && <p className="rounded-md border border-border bg-panel2 px-2.5 py-1.5 text-xs text-text">{notice}</p>}
        </>
      ) : (
        <TradeToasts error={error} notice={notice} />
      )}

      {/* 상장 예정 코인 — 롱/숏 대신 남은 시간(§ components/Listing.tsx). 모바일에서 아래 바가 있으면 거기에만 그린다(같은 버튼 두 벌 금지). */}
      {!useBar &&
        (listing.pending ? (
          listingBox('mt-auto py-2')
        ) : (
          <div className="mt-auto grid grid-cols-2 gap-2">
            {longBtn('py-2')}
            {shortBtn('py-2')}
          </div>
        ))}
    </div>
  );
}
