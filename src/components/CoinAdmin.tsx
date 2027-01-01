import { useCallback, useEffect, useRef, useState } from 'react';
import { Coins } from 'lucide-react';
import TradeDialog from './TradeDialog';
import { api, type CoinAction, type CoinAdminRow, type CoinAdminState } from '@/services/api';
import { phaseOfCoin, useCoinStore, type CoinPhase } from '@/store/useCoinStore';
import { fmtPrice, roundVirtual, virtualPrecision } from '@/format';
import { pairLabel } from '@/symbols';
import { fmtListingAt, fmtRemain } from './Listing';

/**
 * 코인 관리(운영자 계정에만 보인다, 2027-01-01) — 가상 코인의 상장·상폐를 코드 수정·배포 없이 여기서 한다.
 * 규칙(이름·가격·개수 상한·시각)은 전부 서버가 정한다(functions/api/coins.ts) — 여기선 보내고, 거절 사유를 그대로 보여준다.
 * 상폐는 되돌릴 수 없고(차트 기록이 지워진다) 남의 포지션을 닫으므로, 보내기 전에 무슨 일이 생기는지 확인창으로 보여준다.
 */

type When = 'now' | '1h' | '24h' | 'pick';
const WHEN_LABEL: Record<When, string> = { now: '지금 바로', '1h': '1시간 뒤', '24h': '24시간 뒤', pick: '시간 지정' };
const KST_MS = 9 * 3600_000;
/** datetime-local 칸의 값 ↔ ms. 이 기기의 시간대와 무관하게 **한국 시간**으로 읽고 쓴다. */
const toInput = (ms: number) => new Date(ms + KST_MS).toISOString().slice(0, 16);
const fromInput = (v: string) => Date.parse(`${v}:00+09:00`);
const nextHour = () => toInput(Math.ceil((Date.now() + 60_000) / 3600_000) * 3600_000);

/** 고른 시각 → 서버에 보낼 ms. undefined = 지금 바로, NaN = 아직 안 골랐다. */
function atOf(when: When, pick: string): number | undefined {
  if (when === 'now') return undefined;
  if (when === 'pick') return pick ? fromInput(pick) : NaN;
  return Date.now() + (when === '1h' ? 3600_000 : 86_400_000);
}

function WhenPicker({ options, when, pick, onWhen, onPick, label }: {
  options: When[];
  when: When;
  pick: string;
  onWhen: (w: When) => void;
  onPick: (v: string) => void;
  label: string;
}) {
  return (
    <div>
      <div className="grid gap-1" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }} role="group" aria-label={label}>
        {options.map((w) => (
          <button
            key={w}
            type="button"
            aria-pressed={when === w}
            onClick={() => onWhen(w)}
            className={`min-h-10 rounded-lg text-xs font-semibold transition ${when === w ? 'bg-accent/15 text-accent ring-1 ring-accent' : 'bg-panel2 text-muted hover:text-text'}`}
          >
            {WHEN_LABEL[w]}
          </button>
        ))}
      </div>
      {when === 'pick' && (
        <label className="mt-2 flex items-center gap-2 text-xs text-muted">
          <input
            type="datetime-local"
            aria-label={`${label} (한국 시간)`}
            value={pick}
            min={toInput(Date.now())}
            onChange={(e) => onPick(e.target.value)}
            className="min-h-10 min-w-0 flex-1 rounded-lg bg-panel2 px-3 text-sm text-text outline-none ring-1 ring-border focus:ring-accent"
          />
          <span className="shrink-0">한국 시간</span>
        </label>
      )}
    </div>
  );
}

const PHASE: Record<CoinPhase, { text: string; cls: string }> = {
  scheduled: { text: '상장 예정', cls: 'bg-[#f0b90b]/15 text-[#f0b90b]' },
  live: { text: '거래 중', cls: 'bg-up/15 text-up' },
  closing: { text: '상폐 예정', cls: 'bg-down/15 text-down' },
  delisted: { text: '상폐됨', cls: 'bg-panel2 text-muted' },
};
const priceText = (p: number) => fmtPrice(p, virtualPrecision(p));

export default function CoinAdmin({ onClose }: { onClose: () => void }) {
  const feed = useCoinStore((s) => s.feed);
  const [data, setData] = useState<CoinAdminState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ at: string; msg: string } | null>(null); // at = 사유를 보여줄 자리('' = 상장 칸 · 심볼 = 그 줄)
  const [, setNow] = useState(0); // 남은 시간 표시를 초마다 다시 그린다
  const acted = useRef(0);

  // 상장 칸
  const [name, setName] = useState('');
  const [price, setPrice] = useState('');
  const [when, setWhen] = useState<When>('now');
  const [pick, setPick] = useState(nextHour);
  // 상폐 시각을 고르는 중인 줄
  const [open, setOpen] = useState<string | null>(null);
  const [dWhen, setDWhen] = useState<When>('24h');
  const [dPick, setDPick] = useState(nextHour);

  const show = useCallback((d: CoinAdminState) => {
    setData(d);
    feed(d.coins); // 심볼 목록도 바로 바뀌게
  }, [feed]);

  // 열려 있는 동안 10초마다 새로(가격·포지션 수·정산 진행). 탭이 숨어 있으면 쉰다. ⚠ 방금 한 일보다 먼저 보낸 응답은 버린다.
  useEffect(() => {
    let alive = true;
    const load = async () => {
      if (document.hidden) return;
      const n = acted.current;
      try {
        const d = await api.coins();
        if (alive && n === acted.current) show(d);
      } catch (e) {
        if (alive) setError((cur) => cur ?? { at: '', msg: (e as Error).message });
      }
    };
    void load();
    const poll = window.setInterval(load, 10_000);
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      alive = false;
      clearInterval(poll);
      clearInterval(clock);
    };
  }, [show]);

  const act = async (at: string, body: CoinAction): Promise<boolean> => {
    if (busy) return false;
    acted.current++;
    setBusy(true);
    setError(null);
    try {
      show(await api.coinAction(body));
      return true;
    } catch (e) {
      setError({ at, msg: (e as Error).message });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const list = async () => {
    const coin = `${name.trim().toUpperCase().replace(/[\s/-]*USDT$/, '')}/USDT`;
    const at = atOf(when, pick);
    if (at !== undefined && !isFinite(at)) return setError({ at: '', msg: '상장 시각을 골라 주세요' });
    const head = `${coin} 코인을 ${priceText(roundVirtual(Number(price)))} USDT에 상장합니다.`; // 서버가 맞추는 호가 단위(유효숫자 4자리)로 보여준다
    if (!window.confirm(at === undefined ? `${head}\n지금 바로 거래가 열립니다.` : `${head}\n상장 시각: ${fmtListingAt(at)} (한국 시간)`)) return;
    if (await act('', { action: 'list', name, price: Number(price), at })) {
      setName('');
      setPrice('');
      setWhen('now');
    }
  };

  const delist = async (c: CoinAdminRow) => {
    const at = atOf(dWhen, dPick);
    if (at !== undefined && !isFinite(at)) return setError({ at: c.symbol, msg: '상폐 시각을 골라 주세요' });
    const coin = pairLabel(c.symbol);
    const text =
      at === undefined
        ? `${coin} 코인을 지금 바로 상폐할까요?\n\n${c.positions + c.orders > 0 ? `· 포지션 ${c.positions}개를 지금 가격으로 정산하고, 걸린 주문 ${c.orders}건을 취소합니다` : '· 지금 걸린 포지션과 주문은 없습니다'}\n· 차트 기록은 지워집니다\n\n되돌릴 수 없습니다.`
        : `${coin} 코인의 상폐를 예약할까요?\n상폐 시각: ${fmtListingAt(at)} (한국 시간)\n\n· 그때까지는 거래할 수 있지만, 주문이 가격을 움직이지 않습니다\n· 그 시각이 되면 남은 포지션을 그때 가격으로 정산하고 주문을 취소합니다\n· 그 뒤 차트 기록은 지워집니다\n\n그 시각 전까지는 취소할 수 있습니다.`;
    if (!window.confirm(text)) return;
    if (await act(c.symbol, { action: 'delist', symbol: c.symbol, at })) setOpen(null);
  };

  const now = Date.now();
  const alive = data?.rows.filter((c) => phaseOfCoin(c, now) !== 'delisted').length ?? 0;
  const errorAt = (at: string) =>
    error?.at === at && <p role="alert" className="mt-2 rounded-lg bg-down/10 px-3 py-2 text-xs text-down">{error.msg}</p>;
  const small = 'min-h-9 shrink-0 rounded-lg border border-border bg-panel2 px-3 text-xs font-semibold text-text hover:bg-elevated disabled:opacity-50';

  return (
    <TradeDialog title="코인 관리" icon={Coins} onClose={onClose}>
      <div className="space-y-5 p-5">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void list();
          }}
        >
          <h3 className="mb-2 text-sm font-bold">새 코인 상장</h3>
          <div className="grid grid-cols-2 gap-2">
            <label className="text-xs text-muted">
              이름
              <span className="mt-1 flex items-center rounded-lg bg-panel2 ring-1 ring-border focus-within:ring-accent">
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value.toUpperCase())}
                  placeholder="CUBE"
                  maxLength={15}
                  autoComplete="off"
                  spellCheck={false}
                  className="min-h-10 w-full min-w-0 bg-transparent px-3 text-sm font-semibold text-text outline-none placeholder:text-muted/60"
                />
                <span className="shrink-0 pr-3">/USDT</span>
              </span>
            </label>
            <label className="text-xs text-muted">
              상장가
              <span className="mt-1 flex items-center rounded-lg bg-panel2 ring-1 ring-border focus-within:ring-accent">
                <input
                  value={price}
                  onChange={(e) => setPrice(e.target.value.replace(/[^\d.]/g, ''))}
                  inputMode="decimal"
                  placeholder="0.333"
                  autoComplete="off"
                  className="min-h-10 w-full min-w-0 bg-transparent px-3 text-sm font-semibold text-text outline-none placeholder:text-muted/60"
                />
                <span className="shrink-0 pr-3">USDT</span>
              </span>
            </label>
          </div>
          <div className="mt-2">
            <WhenPicker options={['now', 'pick']} when={when} pick={pick} onWhen={setWhen} onPick={setPick} label="상장 시각" />
          </div>
          {errorAt('')}
          <button
            type="submit"
            disabled={busy || !name.trim() || !(Number(price) > 0)}
            className="mt-3 min-h-11 w-full rounded-lg bg-accent text-sm font-bold text-bg transition hover:opacity-90 disabled:opacity-40"
          >
            {when === 'now' ? '상장하기' : '상장 예약'}
          </button>
        </form>

        <section>
          <h3 className="mb-2 flex items-baseline justify-between text-sm font-bold">
            코인 목록
            {data && <span className="text-xs font-normal text-muted">{alive} / {data.max}개</span>}
          </h3>
          {!data && <p className="py-4 text-center text-xs text-muted">불러오는 중…</p>}
          <ul className="divide-y divide-border rounded-xl border border-border">
            {data?.rows.map((c) => {
              const phase = phaseOfCoin(c, now);
              const held = `포지션 ${c.positions} · 주문 ${c.orders}`;
              return (
                <li key={c.symbol} className="p-3">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-bold">{pairLabel(c.symbol)}</span>
                    <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold ${PHASE[phase].cls}`}>{PHASE[phase].text}</span>
                    <span className="ml-auto shrink-0 text-sm tabular-nums">
                      {phase === 'delisted' && <span className="mr-1 text-xs text-muted">정산가</span>}
                      {priceText(c.settlePrice ?? c.price)}
                    </span>
                  </div>
                  {(phase === 'scheduled' || phase === 'closing') && (
                    <p className="mt-1 text-xs tabular-nums text-text">
                      {fmtListingAt((phase === 'scheduled' ? c.listAt : c.delistAt)!)} · {fmtRemain(((phase === 'scheduled' ? c.listAt : c.delistAt)! - now) / 1000)} 남음
                    </p>
                  )}
                  <div className="mt-1 flex items-center justify-end gap-2">
                    <span className="mr-auto break-keep text-xs text-muted">
                      {phase === 'delisted'
                        ? c.positions + c.orders > 0
                          ? `정산하는 중 (${held})`
                          : '정산 끝 · 차트 기록을 지우는 중입니다. 다 지워지면 목록에서 사라지고 같은 이름을 다시 쓸 수 있습니다'
                        : phase === 'scheduled'
                          ? '아직 거래 전'
                          : held}
                    </span>
                    {phase === 'scheduled' && (
                      <button
                        className={small}
                        disabled={busy}
                        onClick={() => window.confirm(`${pairLabel(c.symbol)} 코인의 상장 예약을 취소할까요?`) && void act(c.symbol, { action: 'unlist', symbol: c.symbol })}
                      >
                        상장 취소
                      </button>
                    )}
                    {phase === 'closing' && (
                      <button className={small} disabled={busy} onClick={() => void act(c.symbol, { action: 'undelist', symbol: c.symbol })}>
                        상폐 취소
                      </button>
                    )}
                    {(phase === 'live' || phase === 'closing') && (
                      <button
                        className={small}
                        aria-expanded={open === c.symbol}
                        onClick={() => {
                          setOpen(open === c.symbol ? null : c.symbol);
                          setDWhen(phase === 'closing' ? 'pick' : '24h');
                          setDPick(c.delistAt ? toInput(c.delistAt) : nextHour());
                          setError(null);
                        }}
                      >
                        {phase === 'closing' ? '시각 변경' : '상폐'}
                      </button>
                    )}
                  </div>
                  {open === c.symbol && (phase === 'live' || phase === 'closing') && (
                    <div className="mt-2 rounded-lg border border-border p-3">
                      <WhenPicker options={['now', '1h', '24h', 'pick']} when={dWhen} pick={dPick} onWhen={setDWhen} onPick={setDPick} label="상폐 시각" />
                      <button
                        onClick={() => void delist(c)}
                        disabled={busy}
                        className="mt-2 min-h-10 w-full rounded-lg bg-down/15 text-sm font-bold text-down transition hover:bg-down/25 disabled:opacity-50"
                      >
                        {dWhen === 'now' ? '지금 상폐하기' : '상폐 예약'}
                      </button>
                    </div>
                  )}
                  {errorAt(c.symbol)}
                </li>
              );
            })}
          </ul>
        </section>
      </div>
    </TradeDialog>
  );
}
