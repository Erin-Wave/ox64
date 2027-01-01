import { useEffect, useRef, useState } from 'react';
import { Bitcoin, ChevronDown, Search, Star, X } from 'lucide-react';
import { useMarketStore } from '@/store/useMarketStore';
import {
  SYMBOLS,
  KRW_SYMBOLS,
  KRW_NAMES,
  isVirtualSymbol,
  quoteOf,
  baseOf,
  pairLabel,
  categoryOf,
  CATEGORY_ORDER,
  type SymbolCategory,
} from '@/symbols';
import { DelistBadge, ListingCountdownText } from '@/components/Listing';
import { coinPhase, useCoinStore } from '@/store/useCoinStore';
import { api } from '@/services/api';
import { fetchBithumb24h } from '@/services/bithumb';

interface Stat {
  price: number;
  changePct: number;
}

type SortKey = 'symbol' | 'price' | 'change';
type SortDir = 'asc' | 'desc';
type Filter = 'ALL' | 'FAV' | SymbolCategory;

const FILTERS: { key: Filter; label: string }[] = [
  { key: 'FAV', label: '★ 관심' },
  { key: 'ALL', label: '전체' },
  { key: 'USDT', label: 'USDT' },
  { key: 'KRW', label: 'KRW' },
  { key: 'VIRTUAL', label: '가상' },
];
const REAL_SYMBOLS: string[] = [...SYMBOLS, ...KRW_SYMBOLS];
/** 분류 순위(USDT → KRW → 가상) — 이름·가격 정렬은 분류끼리 묶은 뒤 그 안에서 정렬한다. */
const catRank = (s: string) => CATEGORY_ORDER.indexOf(categoryOf(s));

// 마지막으로 고른 분류 필터는 이 브라우저에만 기억한다(열 때마다 다시 누르지 않게). 실패해도 '전체'.
const FILTER_KEY = 'ox64_symbol_filter_v1';
function loadFilter(): Filter {
  try {
    const v = localStorage.getItem(FILTER_KEY);
    return v === 'KRW' || v === 'USDT' || v === 'VIRTUAL' || v === 'FAV' ? v : 'ALL';
  } catch {
    return 'ALL';
  }
}
function saveFilter(f: Filter) {
  try {
    localStorage.setItem(FILTER_KEY, f);
  } catch {
    /* 저장 불가(사생활 보호 모드 등) — 이번 세션만 유지 */
  }
}

// 관심(★) 심볼 — 이 브라우저에만 기억한다(서버·D1 과 무관). 목록에 없는 코인은 안 보일 뿐 지우지 않는다(가상 코인은 상장·상폐로 들고 난다).
const FAV_KEY = 'ox64_symbol_favs_v1';
function loadFavs(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(FAV_KEY) || '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
function saveFavs(f: string[]) {
  try {
    localStorage.setItem(FAV_KEY, JSON.stringify(f));
  } catch {
    /* 저장 불가 — 이번 세션만 */
  }
}

// 프리셋 precisions 맵은 현재 보고 있던(차트로 방문한) 심볼만 채워져 있어서
// 드롭다운의 다른 심볼은 값이 없을 수 있다. 그래서 여기선 가격 크기 기반
// 대략적인 자릿수로 표시한다(정밀 표시는 심볼 선택 후 헤더/차트가 담당).
// 원화는 100원 이상이면 정수(115,340,000 에 ".00" 을 붙이지 않는다).
function fmtAdaptive(price: number, krw: boolean): string {
  if (!isFinite(price)) return '—';
  if (krw && price >= 100) return price.toLocaleString(undefined, { maximumFractionDigits: 0 });
  if (price >= 100) return price.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (price >= 1) return price.toFixed(3);
  if (price >= 0.01) return price.toFixed(5);
  return price.toFixed(8);
}

/** 검색어가 이 심볼에 걸리나 — 'btc', 'BTC/KRW', 'btckrw', '비트' 모두. */
function matches(s: string, q: string): boolean {
  if (!q) return true;
  const up = q.toUpperCase().replace(/\s+/g, '');
  return pairLabel(s).includes(up) || s.includes(up.replace('/', '')) || (KRW_NAMES[s]?.includes(q.trim()) ?? false);
}

/** 심볼 선택 드롭다운 — 검색 + 분류 필터(KRW·USDT·가상) + 현재가·24h 변동률(열려있는 동안 5초 폴링). */
export default function SymbolSelect() {
  const symbol = useMarketStore((s) => s.symbol);
  const setSymbol = useMarketStore((s) => s.setSymbol);
  const coins = useCoinStore((s) => s.coins);
  const [open, setOpen] = useState(false);
  const [stats, setStats] = useState<Record<string, Stat>>({});
  const [virtualStats, setVirtualStats] = useState<Record<string, Stat>>({});
  const [krwStats, setKrwStats] = useState<Record<string, Stat>>({});
  const [sortKey, setSortKey] = useState<SortKey>('symbol');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [filter, setFilterState] = useState<Filter>(loadFilter);
  const [query, setQuery] = useState('');
  const [favs, setFavs] = useState<string[]>(loadFavs);
  const [active, setActive] = useState(0); // 검색창에서 ↑/↓ 로 고르는 줄
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const toggleFav = (s: string) =>
    setFavs((cur) => {
      const next = cur.includes(s) ? cur.filter((x) => x !== s) : [...cur, s];
      saveFavs(next);
      return next;
    });

  const setFilter = (f: Filter) => {
    setFilterState(f);
    saveFilter(f);
  };

  // 열 때마다 검색어를 비우고 검색창에 포커스 — 바로 타이핑해서 찾게. ⚠ 터치 기기(폰)는 포커스하지 않는다 — 열자마자 화상 키보드가
  // 올라와 목록의 절반을 가렸다(탭해서 고르려던 것뿐인데). 검색하려면 검색창을 누르면 된다.
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActive(0);
    if (!window.matchMedia('(pointer: fine)').matches) return;
    const t = window.setTimeout(() => searchRef.current?.focus(), 0);
    return () => window.clearTimeout(t);
  }, [open]);
  // 검색어·분류가 바뀌면 맨 위 줄부터
  useEffect(() => setActive(0), [query, filter]);
  // ↑/↓ 로 고른 줄이 목록 밖이면 보이게
  useEffect(() => {
    if (open) listRef.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const load = async () => {
      try {
        const q = encodeURIComponent(JSON.stringify(SYMBOLS));
        const res = await fetch(`https://api.binance.com/api/v3/ticker/24hr?symbols=${q}`);
        if (!res.ok || !alive) return;
        const arr = (await res.json()) as { symbol: string; lastPrice: string; priceChangePercent: string }[];
        const next: Record<string, Stat> = {};
        for (const x of arr) next[x.symbol] = { price: Number(x.lastPrice), changePct: Number(x.priceChangePercent) };
        if (alive) setStats(next);
      } catch {
        /* 네트워크 오류 무시(다음 주기 재시도) */
      }
    };
    load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [open]);

  // 원화 심볼 — 빗썸 직결(브라우저 → 빗썸, Cloudflare 요청 0). 드롭다운이 열려 있을 때만.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const load = async () => {
      const next = await fetchBithumb24h([...KRW_SYMBOLS]);
      if (alive) setKrwStats(next);
    };
    load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [open]);

  // 가상 마켓은 바이낸스에 없으므로 서버에서 직접: 최근 체결가(가격) + 1시간봉 24개(≈24h)로
  // 변동률을 계산해 실제 코인과 동일하게 가격·24h 정렬에 참여시킨다(데이터 24h 미만이면 최초 시점 대비).
  // ⚠ 가상 코인마다 따로 받아온다 — 하나로 뭉뚱그리면 목록에서 모든 가상 코인이 같은 가격으로 보인다.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const load = async () => {
      if (document.hidden) return; // 이건 Cloudflare 요청이다 — 숨은 탭에선 쓰지 않는다(위 둘은 거래소 직결이라 무관)
      try {
        // ⚠ 가상 코인 전부를 **한 요청**으로(2026-11-20, § functions/api/spot.ts loadVirtualStats) — 예전엔 코인마다 1시간봉 24개를 따로
        // 받아 열어 둔 동안 5초마다 코인 수만큼 요청이 나갔다. 값(마지막 체결가 · 24시간 창의 첫 시가 대비)은 같다. 봇은 안 굴린다.
        // 상장 전 코인은 서버가 빼고 준다.
        const { stats } = await api.spotStats();
        if (!alive) return;
        setVirtualStats(stats);
      } catch {
        /* 네트워크 오류 무시(다음 주기 재시도) */
      }
    };
    load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [open]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'symbol' ? 'asc' : 'desc'); // 가격/변동률은 큰 값부터 보는 게 기본적으로 유용
    }
  };
  const sortArrow = (key: SortKey) => (sortKey === key ? (sortDir === 'asc' ? '▲' : '▼') : '');

  // 모든 마켓이 같은 목록·같은 정렬에 참여한다(stat 은 심볼 종류에 따라 소스만 다름).
  const statOf = (s: string): Stat | undefined =>
    isVirtualSymbol(s) ? virtualStats[s] : quoteOf(s) === 'KRW' ? krwStats[s] : stats[s];

  // 상폐된 코인은 목록에서 빠진다 — 지금 보고 있는 것만 남긴다(왜 멈췄는지 알 수 있게).
  const virtuals = coins.map((c) => c.symbol).filter((s) => s === symbol || coinPhase(s) !== 'delisted');
  const visible = [...REAL_SYMBOLS, ...virtuals].filter(
    (s) => (filter === 'ALL' || (filter === 'FAV' ? favs.includes(s) : categoryOf(s) === filter)) && matches(s, query),
  );
  const sorted = visible.sort((a, b) => {
    // 이름·가격 정렬은 **분류(USDT → KRW → 가상)로 먼저 묶는다** — 원화와 USDT 가격은 단위가 달라 섞으면 무의미하고,
    // '전체'로 볼 때도 마켓별로 모여 있어야 찾기 쉽다. 24h 변동률(%)은 단위가 같아 분류를 넘어 비교한다.
    if (sortKey !== 'change') {
      const r = catRank(a) - catRank(b);
      if (r !== 0) return r;
    }
    let av: number | string;
    let bv: number | string;
    if (sortKey === 'symbol') {
      av = pairLabel(a);
      bv = pairLabel(b);
    } else if (sortKey === 'price') {
      av = statOf(a)?.price ?? -Infinity;
      bv = statOf(b)?.price ?? -Infinity;
    } else {
      av = statOf(a)?.changePct ?? -Infinity;
      bv = statOf(b)?.changePct ?? -Infinity;
    }
    const cmp = av < bv ? -1 : av > bv ? 1 : 0;
    return sortDir === 'asc' ? cmp : -cmp;
  });

  const pick = (s: string) => {
    setSymbol(s);
    setOpen(false);
  };

  const coin = baseOf(symbol);
  return (
    <div className="relative shrink-0">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={`${pairLabel(symbol)} 종목 선택`}
        className="pair-picker flex min-h-11 items-center gap-1 whitespace-nowrap text-base font-bold tracking-tight hover:text-accent md:gap-2 md:text-xl"
      >
        <span aria-hidden className={`hidden h-8 w-8 place-items-center rounded-full text-sm md:grid ${coin === 'BTC' ? 'bg-[#f7931a] text-white' : 'bg-accent/15 text-accent'}`}>
          {coin === 'BTC' ? <Bitcoin className="rotate-12" size={24} /> : coin.slice(0, 2)}
        </span>
        {pairLabel(symbol)}
        {isVirtualSymbol(symbol) && (
          <span className="ml-1 rounded bg-accent/20 px-1 py-0.5 align-middle text-[9px] font-bold text-accent">가상</span>
        )}{' '}
        <ChevronDown size={16} className="text-muted" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-30 bg-black/60 md:bg-transparent" onClick={() => setOpen(false)} />
          <div role="dialog" aria-label="종목 선택" onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false); }}
            className="symbol-list fixed inset-x-0 bottom-0 z-40 flex h-[86dvh] flex-col overflow-hidden rounded-t-2xl border border-border bg-panel shadow-2xl md:absolute md:bottom-auto md:left-0 md:top-full md:mt-1 md:h-auto md:max-h-[min(34rem,calc(100dvh-130px))] md:w-[23rem] md:rounded-xl">
            {/* 검색 + 분류 필터 */}
            <div className="space-y-2 border-b border-border p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center rounded-lg bg-panel2 pl-3 text-muted ring-1 ring-border focus-within:ring-accent">
                  <Search size={17} />
                  <input
                    ref={searchRef}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === 'Enter') {
                        const s = sorted[active] ?? sorted[0];
                        if (s) pick(s);
                      } else if (e.key === 'Escape') setOpen(false);
                      else if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        setActive((a) => Math.max(0, Math.min(sorted.length - 1, a + 1)));
                      } else if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        setActive((a) => Math.max(0, a - 1));
                      }
                    }}
                    aria-label="종목 검색"
                    placeholder="종목 검색 (BTC, 비트코인…)"
                    className="min-w-0 flex-1 bg-transparent px-2.5 py-2.5 text-sm text-text outline-none placeholder:text-muted"
                  />
                </div>
                <button className="grid h-10 w-10 place-items-center rounded-lg text-muted hover:bg-panel2" onClick={() => setOpen(false)} aria-label="닫기"><X size={20} /></button>
              </div>
              <div className="flex gap-1">
                {FILTERS.map((f) => (
                  <button
                    key={f.key}
                    onClick={() => setFilter(f.key)}
                    aria-pressed={filter === f.key}
                    className={`min-h-10 flex-1 rounded-lg text-[13px] font-semibold transition md:min-h-8 ${
                      filter === f.key ? 'bg-accent/10 text-accent' : 'text-muted hover:bg-panel2 hover:text-text'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex min-h-10 items-center justify-between border-b border-border bg-panel px-3 text-xs font-semibold text-muted md:min-h-8">
              <button onClick={() => toggleSort('symbol')} className="transition hover:text-text">
                심볼 {sortArrow('symbol')}
              </button>
              <span className="flex items-center gap-2.5">
                <button onClick={() => toggleSort('price')} className="transition hover:text-text">
                  가격 {sortArrow('price')}
                </button>
                <button onClick={() => toggleSort('change')} className="w-14 text-right transition hover:text-text">
                  24h {sortArrow('change')}
                </button>
              </span>
            </div>
            {sorted.length === 0 && (
              <div className="px-3 py-4 text-center text-xs text-muted">
                {filter === 'FAV' && favs.length === 0 ? '심볼 왼쪽 ☆ 를 누르면 관심 심볼로 모아 볼 수 있습니다' : '검색 결과가 없습니다'}
              </div>
            )}
            <div ref={listRef} className="overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)]">
              {sorted.map((s, i) => {
                const st = statOf(s);
                const virtual = isVirtualSymbol(s);
                const phase = coinPhase(s);
                const krw = quoteOf(s) === 'KRW';
                const up = st ? st.changePct >= 0 : true;
                const fav = favs.includes(s);
                return (
                  // 줄 = ★ 버튼 + 고르기 버튼(버튼 안에 버튼을 둘 수 없어 나란히)
                  <div
                    key={s}
                    onMouseEnter={() => setActive(i)}
                    className={`flex w-full items-center transition hover:bg-panel2 ${s === symbol ? 'bg-panel2' : i === active ? 'bg-panel2/60' : ''}`}
                  >
                    <button
                      onClick={() => toggleFav(s)}
                      aria-pressed={fav}
                      aria-label={fav ? `${pairLabel(s)} 관심 해제` : `${pairLabel(s)} 관심 추가`}
                      title={fav ? '관심 해제' : '관심 심볼에 추가'}
                      className={`grid h-12 w-11 shrink-0 place-items-center transition md:h-10 ${fav ? 'text-[#f0b90b]' : 'text-muted/70 hover:text-muted'}`}
                    >
                      <Star size={16} fill={fav ? 'currentColor' : 'none'} />
                    </button>
                    <button onClick={() => pick(s)} className="flex min-h-12 min-w-0 flex-1 items-center justify-between gap-2 pr-3 text-sm md:min-h-10">
                      <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap font-semibold text-text">
                        {pairLabel(s)}
                        {virtual && <span className="rounded bg-accent/20 px-1 py-0.5 text-[9px] font-bold text-accent">가상</span>}
                        {virtual && <DelistBadge symbol={s} />}
                        {krw && KRW_NAMES[s] && <span className="truncate text-[10px] font-normal text-muted">{KRW_NAMES[s]}</span>}
                      </span>
                      {phase === 'delisted' ? (
                        <span className="shrink-0 text-xs text-muted">상장 폐지</span>
                      ) : phase === 'scheduled' ? (
                        // 상장 예정 — 가격 대신 남은 시간(OKX 식). 줄이 다시 그려질 때 시각이 지났으면 평소 표시로 바뀐다.
                        <span className="flex shrink-0 items-center gap-2.5">
                          <span className="rounded bg-[#f0b90b]/15 px-1 py-0.5 text-[9px] font-bold text-[#f0b90b]">상장 예정</span>
                          <ListingCountdownText symbol={s} className="w-14 text-right text-text" />
                        </span>
                      ) : (
                        <span className="flex shrink-0 items-center gap-2.5">
                          <span className="text-text">{st ? fmtAdaptive(st.price, krw) : '—'}</span>
                          <span className={`w-14 text-right ${up ? 'text-up' : 'text-down'}`}>
                            {st ? `${up ? '+' : ''}${st.changePct.toFixed(2)}%` : '—'}
                          </span>
                        </span>
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
