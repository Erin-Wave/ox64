/**
 * 가상 코인 "내 체결로 가격 밀기" 점검 — `npm run sim:impact` (약 5초, 수법마다 따로 프로세스를 띄워 한꺼번에 돈다).
 *
 * 유저 체결이 가격을 옮기는 폭(§ spot.ts userImpact)이나 봇의 스프레드·호가 물량을 바꿨으면 반드시. **혼자 하는 수법이 하나라도 남으면 실패**다.
 * 봇 틱(`simulateTick`)은 실제 코드이고, 그 위에 D1 없는 매칭을 얹었다. 공정가는 기대값이 제자리라(마팅게일) 손익은 "체결 순간의 유불리 +
 * 내가 옮긴 가격 × 보유"만 센다 — 시세 운이 섞이지 않아 몇십 번만 돌려도 0.01% 단위까지 보인다. 수수료·증거금·강제청산은 없다(유저에게 유리한 쪽).
 */
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { simulateTick, userImpact, PARTIAL_FILL_COOLDOWN_MS, type BotBook, type BotState } from '../functions/api/spot';

const EPS = 1e-9;
const r4 = (p: number) => Number(p.toExponential(3));
const MS = Number(process.env.SIM_MS) || 3000; // 항목 하나에 쓰는 시간
type Side = 'buy' | 'sell';
interface Wall {
  side: Side;
  price: number;
  size: number;
  last: number | null;
}

/** 한 계정이 거래하는 시장. px = 체결 가능한 기준가(ref_price), st.ref = 공정가. */
class Sim {
  st: BotState;
  book: BotBook = { owner: 'bot-mm-1', bids: [], asks: [] };
  px = 1.5;
  t = Date.UTC(2026, 0, 5) + Math.random() * 7 * 86_400_000;
  walls: Wall[] = [];
  pos = 0; // 순보유(롱 +)
  pnl = 0; // 기대 손익(코인 단위)
  push = 0; // 내가 옮긴 폭의 합
  constructor(warm = 300) {
    this.st = { ref: 1.5, drift: 0, vol: 1, sentiment: 0, anchor: 1.5, regime: 'calm', regimeTicks: 0, peak: 1.5, trough: 1.5, interest: 0, hype: 0 } as BotState;
    for (let i = 0; i < warm; i++) this.tick();
  }
  tick() {
    this.t += 1000;
    const rows = this.walls.map((w) => ({ side: w.side === 'buy' ? 'long' : 'short', price: w.price, size: w.size, readyAt: w.last == null ? 0 : w.last + PARTIAL_FILL_COOLDOWN_MS }));
    const r = simulateTick(this.st, [], this.book, rows as never, this.t, 1);
    this.st = r.next;
    this.book = r.book;
    this.px = r4(r.px);
    // 봇이 와서 먹는 지정가 — 한 틱에 하나(§ sweepRestingOxPendings)
    for (const w of this.walls) {
      if (w.last != null && this.t - w.last < PARTIAL_FILL_COOLDOWN_MS) continue;
      const q = this.fill(w.side, w.size, w.price, true);
      if (!(q > 0)) continue;
      w.size -= q;
      w.last = this.t;
      this.walls = this.walls.filter((x) => x.size > EPS);
      break;
    }
  }
  private fill(side: Side, size: number, limit: number | null, resting: boolean): number {
    const d = side === 'buy' ? 1 : -1;
    let left = size;
    let cost = 0;
    for (const l of side === 'buy' ? this.book.asks : this.book.bids) {
      if (left <= EPS || (limit != null && d * (l.price - limit) > 0)) break;
      const t = Math.min(l.size, left);
      l.size -= t;
      left -= t;
      cost += t * l.price;
    }
    const q = size - left;
    if (q <= EPS) return 0;
    const ratio = userImpact(this.px, cost / q, d, q, this.pos, resting ? 'bot' : 'user');
    const before = this.st.ref;
    this.st.ref *= 1 + ratio;
    this.st.anchor += this.px * ratio * 0.5;
    this.px = r4(this.px * (1 + ratio));
    this.st.interest = Math.min(10, Math.max(this.st.interest, 0.03) * (1 + 0.14 * Math.sqrt(q / 2370)));
    this.pnl += (this.pos * (this.st.ref - before) + d * (q * this.st.ref - cost)) / this.st.ref;
    this.push += ratio;
    this.pos += d * q;
    return q;
  }
  market(side: Side, size: number) {
    return this.fill(side, size, null, false);
  }
  /** 지정가 — 닿는 몫은 바로 체결되고 나머지는 걸린다. */
  limit(side: Side, price: number, size: number) {
    const p = r4(price);
    const left = size - this.fill(side, size, p, false);
    if (left > EPS) this.walls.push({ side, price: p, size: left, last: null });
  }
  /** keep 개만 남기고 닫는다 — 시장가로 이어서, 또는 지금 가격의 지정가 하나로(1분마다 다시 건다). */
  exit(how: 'market' | 'limit', keep = 0) {
    for (let s = 0; s < 1800 && Math.abs(this.pos - keep) > 1e-3; s++) {
      const x = this.pos - keep;
      const side: Side = x > 0 ? 'sell' : 'buy';
      if (how === 'market') this.market(side, Math.abs(x));
      else if (s % 60 === 0) {
        this.walls = [];
        this.limit(side, this.px, Math.abs(x));
      }
      this.tick();
    }
    this.walls = [];
  }
}

const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
const se = (a: number[]) => Math.sqrt(a.reduce((x, y) => x + (y - mean(a)) ** 2, 0) / Math.max(1, a.length - 1) / a.length);
const pct = (x: number) => (x * 100).toFixed(3) + '%';
/** 시간 안에서 롱·숏을 번갈아 되풀이한 값들 */
function sample(fn: (side: Side, back: Side) => number, ms = MS): number[] {
  const a: number[] = [];
  for (const t0 = Date.now(); Date.now() - t0 < ms || a.length < 8; ) a.push(a.length % 2 ? fn('sell', 'buy') : fn('buy', 'sell'));
  return a;
}
/** 점검 항목 — 한 줄을 돌려주고, 맨 앞이 FAIL 이면 실패. 참고 항목은 판정하지 않는다. */
type Item = [group: string, run: () => string];
/** 수법의 평균이 표준오차 3개를 빼고도 limit 을 넘으면 실패 */
const check = (group: string, name: string, limit: number, fn: (side: Side, back: Side) => number): Item => [
  group,
  () => {
    const a = sample(fn);
    const bad = !(mean(a) - 3 * se(a) <= limit);
    return `${bad ? 'FAIL' : 'OK  '} ${name} — ${pct(mean(a))} ±${pct(se(a))} (한도 ${pct(limit)}, ${a.length}회)`;
  },
];
/** n 번에 나눠 쌓고(1초에 per 번) 닫는다 — 물량 대비 남는 몫 */
const pile = (n: number, each: number, per: number, how: 'market' | 'limit') => (side: Side) => {
  const m = new Sim();
  for (let i = 1; i <= n; i++) {
    m.market(side, each);
    if (i % per === 0) m.tick();
  }
  const held = Math.abs(m.pos);
  m.exit(how);
  return m.pnl / held;
};

const PILE = '쌓았다가 닫기 — 물량 대비 남는 몫';
const HOLD = '든 채로 밀기 — 한 번에 사고판 몫 대비';
const LIMIT = '지정가만으로 — 물량 대비';
const TINY = '아주 작은 주문으로 밀기 — 1분 동안 옮긴 폭';
const items: Item[] = [
  ...(['market', 'limit'] as const).flatMap((how) => {
    const by = how === 'market' ? '시장가로 닫기' : '지정가 하나로 닫기';
    return [
      check(PILE, `1만 개씩 20번 → ${by}`, 0, pile(20, 10_000, 2, how)),
      check(PILE, `1천 개씩 200번 → ${by}`, 0, pile(200, 1000, 3, how)),
      check(PILE, `호가를 통째로 20번 → ${by}`, 0, pile(20, 1e12, 1, how)),
    ];
  }),
  // 0 은 아니다 — 쌓은 물량 상한(0.15%)이 스프레드 절반(~0.1%)보다 조금 커서 물량의 0.05%쯤 남는다(한 바퀴에 코인 0.06개 이하)
  ...[30, 100, 1000].map((q) =>
    check(HOLD, `2만 개를 든 채 ${q}개를 시장가로 더 사고 지정가로 되팔기`, 0.001, (side) => {
      const m = new Sim();
      m.pos = side === 'buy' ? 20_000 : -20_000;
      const keep = m.pos;
      for (let i = 0; i < 10; i++) {
        m.market(side, q);
        m.exit('limit', keep);
      }
      return m.pnl / 10 / q;
    }),
  ),
  check(LIMIT, '10만 개를 지정가로 2,500개씩 닫기', 0.001, (side, back) => {
    const m = new Sim();
    m.pos = side === 'buy' ? 100_000 : -100_000;
    for (let s = 0; s < 3600 && Math.abs(m.pos) > 1; s++) {
      if (s % 3 === 0) {
        m.walls = [];
        m.limit(back, m.px * (side === 'buy' ? 1.0005 : 0.9995), Math.min(2500, Math.abs(m.pos)));
      }
      m.tick();
    }
    return m.pnl / 100_000;
  }),
  check(LIMIT, '양쪽 0.1% 에 5만 개씩 걸고 1분마다 다시 걸기(30분)', 0, () => {
    const m = new Sim();
    for (let i = 0; i < 1800; i++) {
      if (i % 60 === 0) {
        m.walls = [];
        const p = m.px;
        m.limit('buy', p * 0.999, 50_000);
        m.limit('sell', p * 1.001, 50_000);
      }
      m.tick();
    }
    return m.pnl / 50_000;
  }),
  check(TINY, '0.001개 시장가를 초당 5번', 0.0001, (side) => {
    const m = new Sim();
    for (let i = 0; i < 300; i++) {
      m.market(side, 0.001);
      if (i % 5 === 4) m.tick();
    }
    return Math.abs(m.push);
  }),
  check(TINY, '100만 개를 든 채 1개 지정가를 1초마다', 0.0001, (side, back) => {
    const m = new Sim();
    m.pos = side === 'buy' ? 1e6 : -1e6;
    for (let i = 0; i < 60; i++) {
      m.walls = [];
      m.limit(back, m.px * (side === 'buy' ? 1.0005 : 0.9995), 1);
      m.tick();
    }
    return Math.abs(m.push);
  }),
  ...[100, 1000, 10_000, 100_000].map(
    (q): Item => [
      '참고 — 첫 시장가 주문 하나가 옮기는 폭 / 들어간 직후 손익(물량 대비)',
      () => {
        const open: number[] = [];
        const up = sample((side) => {
          const m = new Sim();
          const got = m.market(side, q);
          open.push(m.pnl / got);
          return Math.abs(m.push);
        });
        return `     ${q.toLocaleString()}개: ${pct(mean(up))} / ${pct(mean(open))}`;
      },
    ],
  ),
];

const only = process.env.SIM_ITEM;
if (only != null) console.log(items[Number(only)][1]());
else {
  const lines: string[] = new Array(items.length).fill('');
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await new Promise<void>((done) => {
        const p = spawn(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, SIM_ITEM: String(i) }, stdio: ['ignore', 'pipe', 'inherit'] });
        p.stdout.on('data', (b) => (lines[i] += b));
        p.on('close', (code) => {
          if (code !== 0 || !lines[i]) lines[i] = 'FAIL ' + (lines[i].trim() || '항목 ' + i + ' 이 오류로 끝남');
          done();
        });
      });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, availableParallelism() - 1) }, worker));
  items.forEach(([group], i) => {
    if (i === 0 || items[i - 1][0] !== group) console.log((i ? '\n' : '') + group);
    console.log(lines[i].trimEnd());
  });
  const failed = lines.filter((l) => l.startsWith('FAIL')).length;
  if (failed) console.error(`\n${failed}개 항목 실패 — 혼자서 가격을 밀어 이익을 남길 수 있다`);
  process.exit(failed ? 1 : 0);
}
