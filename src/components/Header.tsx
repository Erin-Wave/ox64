import { ArrowRightLeft, ChartCandlestick, ChevronDown, ChevronRight, Coins, LogOut, Menu, RotateCw, Settings2, Trophy, Wallet, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useState } from 'react';
import { useMarketStore, selectLastPrice, selectLastTakerSide, precisionOf } from '@/store/useMarketStore';
import { useTradingStore } from '@/store/useTradingStore';
import { fmtKrw, fmtQty, fmtQtyShort, fmtPct, fmtMoneyShort, fmtPrice, fmtPriceShort, fmtUsd, fmtUsdShort } from '@/format';
import { baseOf, quoteOf } from '@/symbols';
import ConvertModal from './ConvertModal';
import SymbolSelect from '@/components/SymbolSelect';
import Logo from './Logo';
import VipBadge from './VipBadge';
import { useEquity } from '@/hooks/useEquity';
import { useDayStats } from '@/hooks/useDayStats';

const CoinAdmin = lazy(() => import('./CoinAdmin')); // 운영자만 쓰는 화면 — 다른 사람은 내려받지 않는다

export default function Header({
  onOpenRank,
  onOpenSettings,
  onOpenVip,
}: {
  onOpenRank: () => void;
  onOpenSettings: () => void;
  onOpenVip: () => void;
}) {
  const symbol = useMarketStore((s) => s.symbol);
  const lastPrice = useMarketStore(selectLastPrice);
  const lastTakerSide = useMarketStore(selectLastTakerSide);
  const precisions = useMarketStore((s) => s.precisions);
  const connected = useMarketStore((s) => s.connected);
  const refillsLeft = useTradingStore((s) => s.refillsLeft);
  const refill = useTradingStore((s) => s.refill);
  const busy = useTradingStore((s) => s.busy);
  const name = useTradingStore((s) => s.name);
  const logout = useTradingStore((s) => s.logout);
  const vipTier = useTradingStore((s) => s.vipTier);
  const feeRate = useTradingStore((s) => s.feeRate);
  const vipNextAt = useTradingStore((s) => s.vipNextAt);
  const totalVolume = useTradingStore((s) => s.totalVolume);
  // 현재 등급 구간을 얼마나 채웠는지(0~1). VipModal 과 같은 식.
  // ⚠ 등급이 무한이라 하한은 서버가 내려준 `vipFrom` 을 쓴다(예전엔 등급표에서 찾아 썼는데, 이제 표는
  // 현재 등급 주변 창만 오므로 찾기 방식은 창을 벗어나는 순간 조용히 0 이 된다).
  const vipFrom = useTradingStore((s) => s.vipFrom);
  const vipProgress =
    vipNextAt == null ? 1 : Math.min(1, Math.max(0, (totalVolume - vipFrom) / Math.max(1, vipNextAt - vipFrom)));
  const [showMenu, setShowMenu] = useState(false);
  const [showConvert, setShowConvert] = useState(false);
  const [showCoins, setShowCoins] = useState(false);
  const coinAdmin = useTradingStore((s) => s.coinAdmin);
  const krwBalance = useTradingStore((s) => s.krwBalance);
  const positions = useTradingStore((s) => s.positions);

  // 평가자산(equity) = 여유잔고 + Σ(잠긴 증거금 + 미실현손익) — 식은 `useEquity` 한 곳에만 둔다
  // (파산 팝업 RefillModal 과 같은 판정을 써야 "버튼은 활성인데 팝업은 안 뜨는" 어긋남이 안 생긴다).
  // ⚠ 지갑이 둘(USDT/원화)이라 헤더의 평가자산은 **합산(원화는 USDT 환산)** 이고, 원화 노출이 있으면 원화 지갑
  // 평가자산을 옆에 따로 보여준다(강제청산은 지갑별이라 원화 쪽 여유를 따로 봐야 한다).
  const { equity, wallets, broke: canRefill } = useEquity();
  const hasKrw = krwBalance !== 0 || positions.some((p) => quoteOf(p.symbol) === 'KRW');
  // 마지막 체결이 매수 테이커면 매수색, 매도 테이커면 매도색 — 아직 체결이 없으면 기본색.
  const priceColor = lastTakerSide === 'buy' ? 'text-up' : lastTakerSide === 'sell' ? 'text-down' : 'text-text';
  // 오늘 등락률 = 현재가 ÷ 0시 기준가(전일 종가) — 호가창 가격 옆 등락률과 같은 기준(업비트·빗썸 "전일대비", § useDayStats).
  // 받기는 호가창과 함께 한 번(useDayStats 캐시). 기준가를 아직 모르면 비운다.
  const trades = useMarketStore((s) => s.recentTrades[symbol]);
  const { ref: dayRef, power } = useDayStats(symbol, trades);
  const dayChg = lastPrice != null && dayRef ? ((lastPrice - dayRef) / dayRef) * 100 : null;

  const prec = precisionOf(precisions, symbol);
  const volume = power ? power.buy + power.sell : null;

  useEffect(() => {
    if (!showMenu) return;
    const dismiss = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowMenu(false);
    };
    window.addEventListener('keydown', dismiss);
    return () => window.removeEventListener('keydown', dismiss);
  }, [showMenu]);

  const fromMenu = (action: () => void) => () => {
    setShowMenu(false);
    action();
  };

  return (
    <header className="trade-header">
      <div className="brand-nav">
        <Logo className="h-[18px] w-auto shrink-0 text-accent" />
        <span className="flex h-full items-center gap-2 border-b-2 border-accent font-bold text-accent">
          <ChartCandlestick size={18} /> 모의 거래
        </span>
        <button onClick={onOpenRank} className="flex h-full items-center gap-2 font-semibold text-muted hover:text-text">
          <Trophy size={17} /> 랭킹
        </button>
      </div>

      <div className="market-strip">
        <SymbolSelect />
        <div className="market-price">
          <span className={`truncate font-bold ${priceColor}`}
            title={lastPrice != null ? `${fmtPrice(lastPrice, prec)} ${quoteOf(symbol)}` : undefined}>
            {lastPrice != null ? fmtPriceShort(lastPrice, prec, 9) : '—'}
          </span>
          {dayChg != null && (
            <span
              className={`day-change ${dayChg >= 0 ? 'text-up' : 'text-down'}`}
              title="오늘 등락률 · 한국시간 0시 가격 대비"
            >
              {dayChg >= 0 ? '+' : ''}{dayChg.toFixed(2)}%
            </span>
          )}
        </div>
        <dl className="market-stats">
          <div>
            <dt>0시 기준가</dt>
            <dd title={dayRef == null ? undefined : fmtPrice(dayRef, prec)}>
              {dayRef == null ? '—' : fmtPriceShort(dayRef, prec, 9)}
            </dd>
          </div>
          <div>
            <dt>오늘 거래량 ({baseOf(symbol)})</dt>
            <dd title={volume == null ? undefined : fmtQty(volume)}>{volume == null ? '—' : fmtQtyShort(volume, 9)}</dd>
          </div>
          <div>
            <dt>체결강도</dt>
            <dd title={power?.pct == null ? undefined : `${fmtPct(power.pct, 2)}%`}>
              {power?.pct == null ? '—' : `${power.pct >= 1e8 ? fmtUsdShort(power.pct, 8) : fmtPct(power.pct, 2)}%`}
            </dd>
          </div>
        </dl>
        <span className="connection" title={connected ? '실시간 시세 연결됨' : '시세 연결 대기 중'}>
          <span className={`h-1.5 w-1.5 rounded-full ${connected ? 'bg-up' : 'bg-muted'}`} />
          <span className="hidden md:inline">{connected ? '실시간' : '연결 대기'}</span>
        </span>
      </div>

      <div className="account-nav">
        <Wallet size={18} className="hidden text-muted lg:block" />
        <div className="account-value" title={hasKrw
          ? `총 평가자산 ${fmtUsd(equity)} USDT (USDT 지갑 ${fmtUsd(wallets.USDT)} + 원화 지갑 ${fmtKrw(wallets.KRW)} KRW 환산)`
          : `평가자산 ${fmtUsd(equity)} USDT`}>
          <span>{hasKrw ? '총 평가자산' : '평가자산'}<span className="min-[375px]:hidden"> (USDT)</span></span>
          <strong>{fmtUsdShort(equity, 9)} <small>USDT</small></strong>
        </div>
        {hasKrw && (
          <div className="account-value hidden lg:flex" title={`원화 지갑 평가자산 ${fmtKrw(wallets.KRW)} KRW`}>
            <span>원화 평가자산</span>
            <strong>{fmtMoneyShort(wallets.KRW, 'KRW', 9)} <small>KRW</small></strong>
          </div>
        )}
        <button onClick={() => setShowConvert(true)} title="USDT ↔ KRW 환전 (수수료 없음)"
          className="hidden h-9 items-center gap-1.5 rounded-lg bg-panel2 px-3 text-sm font-semibold hover:bg-elevated md:flex">
          <ArrowRightLeft size={15} /> 환전
        </button>
        {canRefill && (
          <button onClick={() => refill()} disabled={busy || refillsLeft <= 0}
            className="hidden h-9 rounded-lg bg-accent/10 px-2 text-xs font-semibold text-accent disabled:opacity-50 md:block">
            +1만 리필 ({refillsLeft}/3)
          </button>
        )}
        <button onClick={onOpenSettings} aria-label="설정" title="설정"
          className="hidden h-10 w-10 place-items-center rounded-lg text-muted hover:bg-panel2 hover:text-text md:grid">
          <Settings2 size={20} />
        </button>
        <div className="relative">
          <button onClick={() => setShowMenu((v) => !v)} aria-label="더보기" aria-expanded={showMenu}
            className="account-toggle">
            <Menu size={21} className="md:hidden" />
            <span className="hidden h-8 w-8 place-items-center rounded-full bg-accent/10 font-bold text-accent md:grid">
              {name?.slice(0, 1).toUpperCase()}
            </span>
            <span className="hidden max-w-[6rem] truncate text-sm font-semibold lg:block">{name}</span>
            <ChevronDown size={15} className="hidden text-muted md:block" />
          </button>
          {showMenu && (
            <>
              <div className="fixed inset-0 z-30 bg-black/50 md:bg-transparent" onClick={() => setShowMenu(false)} />
              <div role="dialog" aria-label="계정 메뉴" className="account-menu">
                <div className="mb-2 flex items-center justify-between px-2 md:hidden">
                  <Logo className="h-[15px] w-auto text-accent" />
                  <button onClick={() => setShowMenu(false)} aria-label="닫기"><X size={19} /></button>
                </div>
                <button className="w-full rounded-lg bg-panel2 px-3 py-3 text-left" onClick={fromMenu(onOpenVip)}>
                  <span className="flex items-center gap-2 text-sm font-bold">
                    <span className="truncate">{name}</span>
                    <VipBadge tier={vipTier} feeRate={feeRate} nextAt={vipNextAt} totalVolume={totalVolume} />
                    <ChevronRight size={16} className="ml-auto text-muted" />
                  </span>
                  <span className="mt-2 block h-1 overflow-hidden rounded-full bg-elevated">
                    <span className="block h-full rounded-full bg-accent" style={{ width: `${vipProgress * 100}%` }} />
                  </span>
                </button>
                <div className="menu-items">
                  <button onClick={fromMenu(() => setShowConvert(true))}>
                    <ArrowRightLeft /> 환전
                    {hasKrw && <span className="ml-auto text-xs text-muted" title={fmtKrw(wallets.KRW)}>{fmtMoneyShort(wallets.KRW, 'KRW', 9)} KRW</span>}
                  </button>
                  <button onClick={fromMenu(refill)} disabled={busy || refillsLeft <= 0 || !canRefill}
                    title="평가자산이 0 이하일 때 가능 (포지션이 없으면 1 USDT 미만)">
                    <RotateCw /> 10,000 USDT 리필 <span className="ml-auto text-xs">{refillsLeft}/3</span>
                  </button>
                  <button onClick={fromMenu(onOpenRank)}><Trophy /> 랭킹</button>
                  <button onClick={fromMenu(onOpenSettings)}><Settings2 /> 설정</button>
                  {coinAdmin && <button onClick={fromMenu(() => setShowCoins(true))}><Coins /> 코인 관리</button>}
                  <button onClick={fromMenu(logout)} className="border-t border-border text-muted"><LogOut /> 로그아웃</button>
                </div>
              </div>
            </>
          )}
        </div>
        <VipBadge tier={vipTier} feeRate={feeRate} nextAt={vipNextAt} totalVolume={totalVolume}
          className="hidden md:block" onClick={onOpenVip} />
      </div>
      {showConvert && <ConvertModal onClose={() => setShowConvert(false)} />}
      {showCoins && coinAdmin && (
        <Suspense fallback={null}>
          <CoinAdmin onClose={() => setShowCoins(false)} />
        </Suspense>
      )}
    </header>
  );
}
