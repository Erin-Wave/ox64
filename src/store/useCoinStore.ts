import { create } from 'zustand';
import { isVirtualSymbol } from '@/symbols';

/**
 * 가상 코인 목록(2027-01-01) — 상장·상폐는 운영자가 화면(components/CoinAdmin.tsx)에서 하고, 서버가 계정 상태 응답마다 지금 목록을 싣는다
 * (functions/_coins.ts coinsForClient). 그래서 새 코인은 배포 없이, 켜 둔 화면에도 30초 안에 나타난다.
 * 상장 전인지·상폐됐는지는 받은 **시각**으로 이 기기 시계가 정한다 — 그 순간에 바로 바뀌게(서버 시계와 몇 초 어긋날 수 있고, 그 사이 보낸
 * 폴링·주문은 서버가 빈 값·거부로 돌려준다).
 */
export interface Coin {
  symbol: string;
  listAt?: number; // 상장 시각(ms) — 상장 전에만 온다
  listPrice?: number;
  delistAt?: number; // 상폐 시각(ms) — 정해졌을 때만
  settlePrice?: number; // 정산가 — 상폐된 뒤에만
}
/** at = 서버가 이 목록을 읽은 시각. */
export interface CoinList {
  at: number;
  list: Coin[];
}
/** scheduled = 상장 전 · live = 거래 중 · closing = 거래 중(상폐 예정) · delisted = 상폐됨(기록까지 지워져 목록에 없는 코인 포함). */
export type CoinPhase = 'scheduled' | 'live' | 'closing' | 'delisted';

interface CoinState {
  at: number; // 0 = 아직 못 받았다
  coins: Coin[];
  feed: (l: CoinList | null | undefined) => void;
}

export const useCoinStore = create<CoinState>((set, get) => ({
  at: 0,
  coins: [],
  // ⚠ 가진 것보다 먼저 읽은 목록은 버린다 — 폴링마다 다른 서버가 답하고 각자 30초까지 낡은 목록을 들고 있어서, 안 거르면 방금 상장한
  // 코인이 나타났다 사라졌다 한다. 내용이 같으면 배열을 그대로 둔다(구독하는 화면이 폴링마다 다시 그려지지 않게).
  feed: (l) => {
    const cur = get();
    if (!l || l.at < cur.at) return;
    set(JSON.stringify(l.list) === JSON.stringify(cur.coins) ? { at: l.at } : { at: l.at, coins: l.list });
  },
}));

/** 일정만 보고 정하는 상태 — 서버 functions/_coins.ts phaseOf 와 같은 식. */
export function phaseOfCoin(c: { listAt?: number | null; delistAt?: number | null; settlePrice?: number | null }, now = Date.now()): CoinPhase {
  if (c.settlePrice != null || (c.delistAt != null && now >= c.delistAt)) return 'delisted';
  if (c.listAt != null && now < c.listAt) return 'scheduled';
  return c.delistAt != null ? 'closing' : 'live';
}
/** 이 심볼의 지금 상태(가상 코인이 아니면 늘 live). 바뀌는 순간 화면을 다시 그려야 하면 components/Listing.tsx useCoinPhase. */
export function coinPhase(symbol: string): CoinPhase {
  if (!isVirtualSymbol(symbol)) return 'live';
  const { at, coins } = useCoinStore.getState();
  const c = coins.find((x) => x.symbol === symbol);
  return c ? phaseOfCoin(c) : at ? 'delisted' : 'live'; // 목록을 아직 못 받았으면 평소처럼 둔다
}
/** 지금 거래할 수 있는가. */
export const isOpenCoin = (symbol: string): boolean => {
  const p = coinPhase(symbol);
  return p === 'live' || p === 'closing';
};
