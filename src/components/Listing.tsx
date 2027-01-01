import { useEffect, useReducer, useRef } from 'react';
import { pairLabel } from '@/symbols';
import { fmtPrice, virtualPrecision } from '@/format';
import { coinPhase, useCoinStore, type Coin, type CoinPhase } from '@/store/useCoinStore';

// ── 가상 코인 상장·상폐 안내(OKX 식 카운트다운, 2026-11-20 · 상폐 2027-01-01) ──────────────────────────────
// 상장 예정 코인은 목록에 미리 뜨고, 고르면 차트 자리에 "상장까지 HH:MM:SS" 를 띄운다. 그동안 통합 폴링·체결강도 받기·주문은 전부
// 쉰다(useSpotPoll·useDayStats·OrderPanel — 서버도 거부한다). 시각이 되면 useCoinPhase 가 다시 그려 폴링이 저절로 시작되고, 첫 폴링이
// 서버에서 상장가로 시장을 연다. 상폐 예정 코인은 거래를 계속하며 남은 시간을 알리고(DelistNotice), 시각이 되면 차트 자리를 덮는다.
// 일정은 서버가 준다(store/useCoinStore.ts). ⚠ 남은 시간은 **이 기기 시계** 기준이다.

/** 시각 표기 — 한국 시간 'YYYY-MM-DD HH:mm'. */
export const fmtListingAt = (at: number) => new Date(at + 9 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');

/** 남은 초 → 'D일 HH:MM:SS' / 'HH:MM:SS'. */
export function fmtRemain(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const d = Math.floor(s / 86400);
  const p2 = (n: number) => String(n).padStart(2, '0');
  const hms = `${p2(Math.floor((s % 86400) / 3600))}:${p2(Math.floor((s % 3600) / 60))}:${p2(s % 60)}`;
  return d > 0 ? `${d}일 ${hms}` : hms;
}

/** 다음에 바뀔 시각(상장 전이면 상장, 상폐 예정이면 상폐). 없으면 0. */
const nextAtOf = (phase: CoinPhase, c?: Coin): number => (phase === 'scheduled' ? c?.listAt : phase === 'closing' ? c?.delistAt : 0) ?? 0;

/** 이 코인의 지금 상태 — **상태가 바뀌는 순간에만** 다시 그린다(초마다 아님: App 에 걸린 폴링 훅도 쓴다). 초가 필요하면 useListing.
 * 250ms 로 재어 그 순간을 최대 0.25초 안에 잡는다. 다가올 일정이 없는 심볼은 타이머를 안 건다. */
export function useCoinPhase(symbol: string): CoinPhase {
  const coin = useCoinStore((s) => s.coins.find((c) => c.symbol === symbol));
  useCoinStore((s) => s.at > 0); // 목록을 처음 받는 순간에도 다시 그린다
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const phase = coinPhase(symbol);
  const nextAt = nextAtOf(phase, coin);
  useEffect(() => {
    if (!nextAt) return;
    const t = window.setInterval(() => {
      if (Date.now() < nextAt) return;
      clearInterval(t);
      redraw();
    }, 250);
    return () => clearInterval(t);
  }, [nextAt]);
  return phase;
}

/** 상태 + 다음 일(상장·상폐)까지 남은 초 — 초마다 다시 그리므로 숫자를 보여주는 작은 컴포넌트에서만. */
export function useListing(symbol: string): { phase: CoinPhase; secLeft: number; coin: Coin | undefined } {
  const coin = useCoinStore((s) => s.coins.find((c) => c.symbol === symbol));
  const phase = useCoinPhase(symbol);
  const nextAt = nextAtOf(phase, coin);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const left = () => (nextAt ? Math.max(0, Math.ceil((nextAt - Date.now()) / 1000)) : 0);
  const secLeft = left();
  const drawn = useRef(secLeft);
  drawn.current = secLeft;
  useEffect(() => {
    if (!nextAt) return;
    const t = window.setInterval(() => {
      if (left() !== drawn.current) redraw();
    }, 250);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextAt]);
  return { phase, secLeft, coin };
}

const fmtCoinPrice = (p: number) => `${fmtPrice(p, virtualPrecision(p))} USDT`;

/** 차트 자리를 덮는 안내 — 상장 전이면 큰 카운트다운, 상폐됐으면 정산가. 거래 중이면 아무것도 안 그린다. */
export function ListingOverlay({ symbol }: { symbol: string }) {
  const { phase, secLeft, coin } = useListing(symbol);
  if (phase === 'live' || phase === 'closing') return null;
  const scheduled = phase === 'scheduled';
  const d = Math.floor(secLeft / 86400);
  const parts: [string, number][] = [
    ...(d > 0 ? ([['일', d]] as [string, number][]) : []),
    ['시간', Math.floor((secLeft % 86400) / 3600)],
    ['분', Math.floor((secLeft % 3600) / 60)],
    ['초', secLeft % 60],
  ];
  const facts: [string, string][] = scheduled
    ? [
        ['상장 시각', `${fmtListingAt(coin!.listAt!)} (한국 시간)`],
        ...(coin!.listPrice ? ([['상장가', fmtCoinPrice(coin!.listPrice)]] as [string, string][]) : []),
      ]
    : [
        ...(coin?.delistAt ? ([['상폐 시각', `${fmtListingAt(coin.delistAt)} (한국 시간)`]] as [string, string][]) : []),
        ...(coin?.settlePrice ? ([['정산가', fmtCoinPrice(coin.settlePrice)]] as [string, string][]) : []),
      ];
  // z-[15]: 차트 범례(z-10) 위 · 드롭다운(배경 z-20, 패널 z-30) 아래 — 위로 올리면 심볼 목록을 가린다
  return (
    <div className="absolute inset-0 z-[15] flex flex-col items-center justify-center gap-3 bg-panel/95 px-4 text-center">
      <div className="flex items-center gap-2">
        <span className="text-lg font-extrabold text-text md:text-xl">{pairLabel(symbol)}</span>
        <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${scheduled ? 'bg-accent/20 text-accent' : 'bg-down/15 text-down'}`}>
          {scheduled ? '신규 상장' : '상장 폐지'}
        </span>
      </div>
      {scheduled && (
        <>
          <div className="text-xs text-muted">거래 시작까지</div>
          <div className="flex items-end gap-1.5 md:gap-2" role="timer" aria-live="off" aria-label={`상장까지 ${fmtRemain(secLeft)}`}>
            {parts.map(([unit, v], i) => (
              <div key={unit} className="flex items-end gap-1.5 md:gap-2">
                {i > 0 && <span className="pb-5 text-xl font-bold text-muted md:text-2xl">:</span>}
                <div className="flex flex-col items-center gap-1">
                  <span className="min-w-[2.6rem] rounded-md bg-panel2 px-2 py-1.5 text-2xl font-extrabold tabular-nums text-text ring-1 ring-border md:min-w-[3.4rem] md:text-4xl">
                    {String(v).padStart(2, '0')}
                  </span>
                  <span className="text-[10px] text-muted">{unit}</span>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
      {facts.length > 0 && (
        <dl className="mt-1 grid grid-cols-[auto_auto] gap-x-3 gap-y-1 text-xs">
          {facts.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-left text-muted">{k}</dt>
              <dd className="text-right font-semibold text-text">{v}</dd>
            </div>
          ))}
        </dl>
      )}
      <p className="max-w-xs text-[11px] leading-relaxed text-muted">
        {scheduled
          ? '시각이 되면 이 화면에서 바로 거래가 열립니다. 상장 전에는 주문할 수 없습니다.'
          : '거래가 끝난 코인입니다. 남아 있던 포지션은 정산가로 정산되고, 걸려 있던 주문은 취소됩니다.'}
      </p>
    </div>
  );
}

/** 상폐 예정 안내 줄(차트 위) — 거래는 계속되므로 차트를 덮지 않는다. 상폐 예정이 아니면 아무것도 안 그린다. */
export function DelistNotice({ symbol }: { symbol: string }) {
  const { phase, secLeft, coin } = useListing(symbol);
  if (phase !== 'closing') return null;
  return (
    <div
      role="status"
      title="상폐 예정인 동안에는 주문이 체결돼도 가격이 움직이지 않습니다"
      className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 border-b border-border bg-down/10 px-3 py-1.5 text-xs"
    >
      <span className="font-bold text-down">상폐 예정</span>
      <span className="font-semibold tabular-nums text-text">
        {fmtListingAt(coin!.delistAt!)} · {fmtRemain(secLeft)} 남음
      </span>
      <span className="text-muted">남은 포지션은 그 시각 가격으로 정산됩니다</span>
    </div>
  );
}

/** '상폐 예정' 뱃지(심볼 목록·포지션 줄). 상폐 예정이 아니면 아무것도 안 그린다. */
export function DelistBadge({ symbol }: { symbol: string }) {
  const at = useCoinStore((s) => s.coins.find((c) => c.symbol === symbol)?.delistAt);
  if (useCoinPhase(symbol) !== 'closing') return null;
  return (
    <span
      className="whitespace-nowrap rounded bg-down/15 px-1 py-0.5 align-middle text-[9px] font-bold text-down"
      title={`${fmtListingAt(at!)} (한국 시간)에 상폐 — 남은 포지션은 그 시각 가격으로 정산됩니다`}
    >
      상폐 예정
    </span>
  );
}

/** 좁은 자리(심볼 목록 줄·호가창·주문 패널)용 남은 시간 — '00:31:12'. 상장 전에만 그린다. */
export function ListingCountdownText({ symbol, className = '' }: { symbol: string; className?: string }) {
  const { phase, secLeft } = useListing(symbol);
  if (phase !== 'scheduled') return null;
  return <span className={`tabular-nums ${className}`}>{fmtRemain(secLeft)}</span>;
}
