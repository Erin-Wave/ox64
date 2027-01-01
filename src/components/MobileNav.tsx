import { useEffect, useState, type RefObject } from 'react';
import { ChartCandlestick, Layers, ListOrdered, Wallet } from 'lucide-react';
import { useTradingStore } from '@/store/useTradingStore';

const SECTIONS = [
  { id: 'chart', label: '차트', Icon: ChartCandlestick },
  { id: 'book', label: '호가', Icon: Layers },
  { id: 'order', label: '주문', Icon: ListOrdered },
  { id: 'positions', label: '포지션', Icon: Wallet },
] as const;

/** 패널은 한 번만 마운트해 차트 확대, 입력 중인 주문, 단축키 리스너를 그대로 둔다. */
export default function MobileNav({ grid, showBook }: { grid: RefObject<HTMLElement>; showBook: boolean }) {
  const count = useTradingStore((s) => s.positions.length);
  const [current, setCurrent] = useState('chart');

  useEffect(() => {
    const scroller = grid.current;
    if (!scroller) return;
    const panels = Array.from(scroller.querySelectorAll<HTMLElement>('.trade-surface'));
    const sync = () => {
      const top = scroller.getBoundingClientRect().top;
      const atEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 2;
      const panel = panels.find((el) => el.getBoundingClientRect().bottom > top + 48);
      setCurrent(atEnd ? 'positions' : panel?.id ?? 'chart');
    };
    sync();
    scroller.addEventListener('scroll', sync, { passive: true });
    const ro = new ResizeObserver(sync);
    ro.observe(scroller);
    panels.forEach((panel) => ro.observe(panel));
    return () => {
      scroller.removeEventListener('scroll', sync);
      ro.disconnect();
    };
  }, [grid, showBook]);

  return (
    <nav aria-label="거래 화면 이동" className="flex border-b border-border">
      {SECTIONS.map(({ id, label, Icon }) => (id !== 'book' || showBook) && (
        <button
          key={id}
          aria-controls={id}
          aria-current={current === id ? 'location' : undefined}
          onClick={() => document.getElementById(id)?.scrollIntoView({ block: 'start' })}
          className="flex min-h-11 flex-1 items-center justify-center gap-1 text-[13px] font-semibold text-muted aria-[current]:text-accent"
        >
          <Icon size={16} />
          {label}
          {id === 'positions' && count > 0 && <span className="text-xs text-accent">{count}</span>}
        </button>
      ))}
    </nav>
  );
}
