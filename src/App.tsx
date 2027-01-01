import { useEffect, useState } from 'react';
import Header from '@/components/Header';
import MobileNav from '@/components/MobileNav';
import Chart from '@/components/Chart';
import OrderBook from '@/components/OrderBook';
import OrderPanel from '@/components/OrderPanel';
import PositionsPanel from '@/components/PositionsPanel';
import Login from '@/components/Login';
import Leaderboard from '@/components/Leaderboard';
import Settings from '@/components/Settings';
import VipModal from '@/components/VipModal';
import RefillModal from '@/components/RefillModal';
import PriceAlerts from '@/components/PriceAlerts';
import { useTradingStore } from '@/store/useTradingStore';
import { useSettingsStore } from '@/store/useSettingsStore';
import { useChartStore } from '@/store/useChartStore';
import { INDICATOR_DEFS } from '@/services/indicatorDefs';
import { useMarkPrices } from '@/hooks/useMarkPrices';
import { useTriggerPoll } from '@/hooks/useTriggerPoll';
import { useSpotPoll } from '@/hooks/useSpotPoll';
import { useTradeTape } from '@/hooks/useTradeTape';
import { useEquity } from '@/hooks/useEquity';
import { usePanelSplit } from '@/hooks/usePanelSplit';
import { useIsDesktop } from '@/hooks/useIsDesktop';
import './trading.css';

export default function App() {
  const init = useTradingStore((s) => s.init);
  const ready = useTradingStore((s) => s.ready);
  const authed = useTradingStore((s) => s.authed);
  const standard = useSettingsStore((s) => s.tradingMode) === 'standard';
  const orderBookOn = useChartStore((s) => s.orderBook);
  const showBook = standard && orderBookOn;
  const desktop = useIsDesktop();
  // 모바일 차트 높이 — 아래 패널 지표(RSI·MACD 등)가 늘면 그만큼 키운다(45vh 에 패널 하나당 +8vh, 최대 69vh). 고정 45vh 였을 땐 오실레이터
  // 두세 개만 올려도 캔들이 한 줄로 납작해졌다(2026-11-18). PC 는 그리드 행이 높이를 정한다.
  const ownPanes = useChartStore((s) => s.indicators.filter((i) => i.visible && INDICATOR_DEFS[i.type].pane === 'own').length);
  const mobileChartVh = 45 + Math.min(3, ownPanes) * 8;

  const [showRank, setShowRank] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showVip, setShowVip] = useState(false);
  // 모바일 아래 거래 바(롱/숏)가 들어갈 자리 — 스크롤 영역 **밖**(맨 아래)이라 차트를 보면서도 늘 손이 닿는다. 내용은 OrderPanel 이
  // 포털로 그린다(주문 상태·submit 이 거기 있다). 콜백 ref 라 자리가 생기면 다시 그려져 OrderPanel 이 받는다.
  const [tradeBarSlot, setTradeBarSlot] = useState<HTMLDivElement | null>(null);
  // 파산(평가자산 0 이하) 안내 팝업 — 강제청산으로 자산이 0 이 된 사람에게 "하루 3회 무료 리필"을 알린다.
  // ⚠ 한 번 닫으면 **자산이 0 을 벗어날 때까지** 다시 뜨지 않는다(2.5초 폴링마다 다시 뜨면 아무것도 못 한다).
  // 리필을 받으면 평가자산이 0 을 넘으므로 자동으로 초기화되고, 다음에 또 파산하면 다시 뜬다.
  const [refillDismissed, setRefillDismissed] = useState(false);

  // 현재 심볼 + 보유 포지션 심볼들의 가격 폴링 (다른 심볼 PnL 갱신)
  useMarkPrices();
  // 지정가/SL/TP 체결 체크(서버는 cron 이 없어 이 폴링이 체결 트리거 역할을 함)
  useTriggerPoll();
  // OX/USDT(가상 코인) 을 보고 있을 때만 잔고/호가/체결 폴링
  useSpotPoll();
  // 현재 심볼 체결 테이프(OrderBook "체결" 탭 + Header 현재가 색상이 둘 다 구독)
  useTradeTape();

  const { broke } = useEquity();
  useEffect(() => {
    if (!broke) setRefillDismissed(false);
  }, [broke]);

  // 데스크톱: 차트 ↔ 포지션 패널 사이 가로줄을 끌어 높이 조절(§ usePanelSplit — 높이는 브라우저에 저장)
  const split = usePanelSplit();

  // 앱 시작 시 세션(쿠키) 확인 (1회)
  useEffect(() => {
    init();
  }, [init]);

  if (!ready) {
    return (
      <div className="flex h-screen items-center justify-center bg-bg text-sm text-muted">
        <span className="animate-pulse">불러오는 중…</span>
      </div>
    );
  }

  if (!authed) return <Login />;

  // ⚠ 높이 100dvh(지원 안 하면 h-screen = 100vh) — 폰의 100vh 는 주소창·툴바를 **숨긴** 높이라 툴바가 떠 있는 동안 화면 맨 아래
  // ~50px(= 아래 거래 바)가 툴바 뒤로 잘렸다. dvh 는 지금 실제로 보이는 높이다. PC 는 둘이 같다.
  return (
    <div className="trade-app flex h-screen flex-col bg-bg text-text" data-layout={desktop ? 'desktop' : 'mobile'} style={{ height: '100dvh' }}>
      <Header onOpenRank={() => setShowRank(true)} onOpenSettings={() => setShowSettings(true)} onOpenVip={() => setShowVip(true)} />

      {/*
        모바일: 차트 → 호가 → 주문 → 포지션. 바로가기와 롱/숏은 스크롤 영역 밖 하단에 고정.
        데스크톱: 2열 그리드 — 좌(차트 위 / 포지션 아래) · 우(호가와 주문, 세로 전체).
        행 높이는 분할선이 정한다(style 의 gridTemplateRows — 모바일은 flex 라 무시된다).
      */}
      <main
        ref={split.gridRef}
        style={{ gridTemplateRows: split.gridRows }}
        className={`trade-grid min-h-0 flex-1 ${desktop ? 'grid overflow-hidden' : 'flex flex-col overflow-y-auto'}`}
      >
        <div
          id="chart"
          style={{ '--chart-vh': `${mobileChartVh}vh` } as React.CSSProperties}
          className={`trade-surface w-full ${desktop ? 'col-start-1 row-start-1 min-h-0' : 'h-[var(--chart-vh)] shrink-0'}`}
        >
          <Chart />
        </div>

        <aside className={`order-rail flex shrink-0 flex-col ${desktop ? 'col-start-2 row-span-2 row-start-1 min-h-0 overflow-y-auto' : ''}`}>
          {showBook && <div id="book" className="trade-surface shrink-0"><OrderBook /></div>}
          <OrderPanel mobileBarSlot={tradeBarSlot} />
        </aside>

        <div id="positions" className={`trade-surface min-h-0 shrink-0 ${desktop ? 'col-start-1 row-start-2 overflow-auto' : ''}`}>
          <PositionsPanel />
        </div>

        {/* 분할선 — 포지션 패널 윗변(가로줄)에 겹쳐 놓은 별도 그리드 칸. 패널 안에 넣으면 패널을 스크롤할 때 같이
            밀려 올라간다. 줄 위아래 4px 씩이 잡히는 영역이고, 마우스를 올리거나 끄는 동안만 줄이 강조된다. */}
        <div
          {...split.handleProps}
          hidden={!desktop}
          className="group relative z-10 col-start-1 row-start-2 -mt-2 h-2 cursor-row-resize touch-none self-start outline-none"
        >
          <span className="absolute inset-x-0 top-1/2 mx-auto h-[3px] w-10 -translate-y-1/2 rounded-full bg-border group-hover:bg-accent" />
          <div
            className={`pointer-events-none absolute inset-x-0 top-1/2 h-0.5 -translate-y-1/2 transition-colors ${
              split.dragging ? 'bg-accent' : 'bg-transparent group-hover:bg-accent/60 group-focus-visible:bg-accent/60'
            }`}
          />
        </div>
      </main>

      {/* 가격 알림은 거래 바가 두 줄이 돼도 버튼을 덮지 않도록 바로 위에 띄운다. */}
      <div className="relative h-0 shrink-0"><PriceAlerts /></div>

      {/* 모바일 아래 거래 바 자리(§ tradeBarSlot) — 스크롤 영역 밖이라 화면을 가리지도, 스크롤에 밀리지도 않는다. */}
      <div className="mobile-dock shrink-0" hidden={desktop}>
        {!desktop && <MobileNav grid={split.gridRef} showBook={showBook} />}
        <div ref={setTradeBarSlot} />
      </div>

      {showRank && <Leaderboard onClose={() => setShowRank(false)} />}
      {showSettings && <Settings onClose={() => setShowSettings(false)} />}
      {showVip && <VipModal onClose={() => setShowVip(false)} />}
      {broke && !refillDismissed && <RefillModal onClose={() => setRefillDismissed(true)} />}
    </div>
  );
}
