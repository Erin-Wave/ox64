import { ADVANCED, BASIC, BUILDINGS, UNITS, nameOf } from './data';
import { Game } from './game';
import { footprintOf } from './map';
import type { Ghost } from './render';
import { ENEMY, PLAYER, TILE, WORLD_H, WORLD_W, type Entity, type Vec } from './types';

const targets = {
  move: '이동할 위치',
  attackMove: '공격할 적이나 위치',
  patrol: '순찰할 위치',
  gather: '미네랄이나 리파이너리',
  repair: '수리하거나 이어 지을 대상',
  rally: '새 유닛이 모일 위치',
};
type Target = keyof typeof targets;
type Mode = Target | 'normal' | 'basic' | 'advanced' | 'place';
const limit = (n: number, max: number) => Math.max(0, Math.min(n, max));

export class Viewport {
  cam = { x: 0, y: 0 };
  width = 0;
  height = 0;
  zoom = 1;
  get vw() { return this.width / this.zoom; }
  get vh() { return this.height / this.zoom; }
  get center() { return this.world(this.width / 2, this.height / 2); }
  private get floor() { return Math.max(.7, this.width / WORLD_W, this.height / WORLD_H); }
  world(x: number, y: number) {
    return { x: this.cam.x + x / this.zoom, y: this.cam.y + y / this.zoom };
  }
  pan(x: number, y: number) {
    this.cam.x = limit(x, WORLD_W - this.vw);
    this.cam.y = limit(y, WORLD_H - this.vh);
  }
  centerOn(v: Vec) {
    this.pan(v.x - this.vw / 2, v.y - this.vh / 2);
  }
  resize(w: number, h: number, home: Vec) {
    if (w === this.width && h === this.height) return;
    const focus = this.width ? this.center : home;
    if (!this.width) {
      // 시작 시 본진 주변의 자원과 일꾼이 함께 보이도록 한다.
      this.zoom = w < 540 ? Math.min(1.45, w / 322) : Math.min(Math.max(1.32, w / 790, h / 490), h / 242);
    }
    this.width = w;
    this.height = h;
    this.zoom = Math.max(this.floor, this.zoom);
    this.centerOn(focus);
  }
  zoomAt(z: number, x = this.width / 2, y = this.height / 2, anchor = this.world(x, y)) {
    this.zoom = Math.max(this.floor, Math.min(Math.max(3.5, this.floor * 2.2), z));
    this.pan(anchor.x - x / this.zoom, anchor.y - y / this.zoom);
  }
}

export type Action = {
  id: string;
  label: string;
  key: string;
  hint?: string;
  cost?: string;
  dim?: boolean;
};

export class Controls {
  readonly g = new Game();
  readonly view = new Viewport();
  readonly home = this.g.buildingsOf(PLAYER)[0];
  readonly groups = new Map<string, number[]>();
  readonly locations = new Map<string, Vec>();
  readonly keys = new Set<string>();
  private mode: Mode = 'normal';
  private blueprint = '';
  private lastKey = { code: '', time: 0 };
  private lastClick = { id: -1, time: 0 };
  private previous = new Map<number, number[]>();
  private lastBase = -1;
  private lastIdle = -1;
  private anchor: Vec | null = null;
  private lastTap: Vec | null = null;
  private queued = false;
  pointer: Vec | null = null;
  dragging = false;
  hand = false;
  paused = false;
  edge = true;
  speed = 1;
  edgeSpeed = 1;
  bottomEdge = false;
  toast = { text: '', until: 0, error: false };
  ping: (Vec & { color: string; time: number }) | null = null;
  get active() { return !this.paused && this.g.status === 'playing'; }
  get selected() { return this.g.selection.map(id => this.g.byId.get(id)).filter((e): e is Entity => !!e); }
  get units() { return this.selected.filter(e => e.owner === PLAYER && e.kind === 'unit'); }
  get workers() { return this.units.filter(u => UNITS[u.type].isWorker); }
  get building() {
    const b = this.selected[0];
    return b?.kind === 'building' && b.owner === PLAYER ? b : null;
  }
  get aim() { return this.mode in targets; }
  get placing() { return this.mode === 'place'; }
  get prompt() {
    if (this.placing) return nameOf(this.blueprint) + ' · 지을 위치 선택';
    if (this.aim) return targets[this.mode as Target] + ' 선택';
    return '';
  }
  get dragBox() {
    const a = this.anchor;
    const v = this.view;
    const p = this.pointer;
    if (!a || !p || !this.dragging) return null;
    return { x1: a.x - v.cam.x, y1: a.y - v.cam.y, x2: p.x / v.zoom, y2: p.y / v.zoom };
  }
  get ghost() {
    if (!this.placing) return null;
    if (this.pointer) return this.site(this.view.world(this.pointer.x, this.pointer.y));
    return this.lastTap ? this.site(this.lastTap) : null;
  }

  notify(text: string, error = false) {
    this.toast = { text, until: performance.now() + 2100, error };
  }
  private clearMode() {
    this.mode = 'normal';
    this.blueprint = '';
    this.lastTap = null;
    this.queued = false;
  }
  resetPointer() {
    this.keys.clear();
    this.bottomEdge = false;
    this.pointer = this.anchor = null;
    this.dragging = false;
  }
  update(ms: number) {
    if (!this.active) return;
    if ((this.placing || this.mode === 'basic' || this.mode === 'advanced') && !this.workers.length) this.clearMode();
    if (this.aim && (this.mode === 'rally' ? !this.building : !this.units.length)) this.clearMode();
    const v = this.view;
    const k = this.keys;
    let x = Number(k.has('ArrowRight')) - Number(k.has('ArrowLeft'));
    let y = Number(k.has('ArrowDown')) - Number(k.has('ArrowUp'));
    if (this.edge && this.pointer && !this.anchor && !this.hand) {
      const edge = (n: number, size: number) => n < 14 ? -1 : n > size - 14 ? 1 : 0;
      if (!x) x = edge(this.pointer.x, v.width);
      if (!y) y = edge(this.pointer.y, v.height);
    }
    if (this.edge && !this.hand && this.bottomEdge && !y) y = 1;
    if (x || y) {
      const step = Math.min(50, ms) * .88 * this.edgeSpeed / v.zoom / Math.hypot(x, y);
      v.pan(v.cam.x + x * step, v.cam.y + y * step);
    }
    if (this.ping && this.g.elapsed - this.ping.time > .7) this.ping = null;
    if (this.g.notice) {
      const alert = this.g.lastAlert;
      if (!alert || alert.time < this.g.elapsed - .15 || this.toast.until < performance.now()) {
        this.notify(this.g.notice, !alert || alert.danger || alert.time < this.g.elapsed - .15);
      }
      this.g.notice = '';
    }
  }

  private select(ids: number[]) {
    this.clearMode();
    const g = this.g;
    if (g.selection.length > 1) for (const id of g.selection) this.previous.set(id, g.selection);
    g.selection = [...new Set(ids)].filter(id => g.byId.has(id));
    if (g.selection.length > 12) {
      this.notify('부대는 최대 12기까지 선택할 수 있습니다');
      g.selection.length = 12;
    }
  }
  group(key: string, action: 'store' | 'add' | 'recall') {
    const ids = (this.groups.get(key) ?? []).filter(id => this.g.byId.has(id));
    if (action !== 'recall') {
      const selected = this.selected.filter(e => e.owner === PLAYER);
      if (!selected.length) return this.notify('아군을 먼저 선택하세요', true);
      const combine = action === 'add' && !this.building && this.g.byId.get(ids[0])?.kind === 'unit';
      const members = [...new Set([...(combine ? ids : []), ...selected.map(e => e.id)])].slice(0, 12);
      this.groups.set(key, members);
      this.notify(key + '번 부대 지정 · ' + members.length);
      this.lastKey.code = '';
      return;
    }
    if (!ids.length) return this.notify(key + '번 부대가 비어 있습니다');
    this.select(ids);
    const time = performance.now();
    if (this.lastKey.code === key && time - this.lastKey.time < 450) {
      this.view.centerOn(this.selected[0]);
      this.pointer = null;
    }
    this.lastKey = { code: key, time };
  }
  base() {
    const bases = this.g.buildingsOf(PLAYER).filter(e => e.type === 'cc');
    this.lastBase = (this.lastBase + 1) % Math.max(1, bases.length);
    this.view.centerOn(bases[this.lastBase] ?? this.home);
    this.pointer = null;
  }
  idle() {
    const idle = this.g.unitsOf(PLAYER).filter(u => u.type === 'scv' && u.order.kind === 'idle');
    if (!idle.length) return this.notify('쉬는 일꾼이 없습니다');
    this.lastIdle = (this.lastIdle + 1) % idle.length;
    const u = idle[this.lastIdle];
    this.select([u.id]);
    this.view.centerOn(u);
    this.pointer = null;
  }
  alert() {
    if (this.g.lastAlert) this.view.centerOn(this.g.lastAlert);
    else this.base();
    this.pointer = null;
  }

  /** 단축키와 버튼이 같은 명령 목록과 실행 경로를 쓴다. */
  actions(): Action[] {
    const cancel = { id: 'cancel', label: '취소', key: 'Esc' };
    const prod = (type: string, build: boolean) => {
      const s = build ? BUILDINGS[type] : UNITS[type];
      return { id: (build ? 'build:' : 'train:') + type, key: s.hotkey,
        label: s.name.replace('서플라이 ', ''), hint: s.desc,
        cost: s.costM + (s.costG ? ' / ' + s.costG : ''),
        dim: !this.g.canAfford(PLAYER, s.costM, s.costG) || !!s.requires && !this.g.hasBuilding(PLAYER, s.requires) };
    };
    if (this.mode === 'basic' || this.mode === 'advanced') {
      const list = this.mode === 'basic' ? BASIC : ADVANCED;
      return [...list.map(t => prod(t, true)), cancel];
    }
    if (this.placing || this.aim) return [cancel];
    const b = this.building;
    if (b) {
      if (b.progress < 1) return [
        ...(!this.g.builder(b) ? [{ id: 'resume', label: '건설 재개', key: '', hint: '가까운 일꾼이 이어서 짓습니다' }] : []),
        { ...cancel, label: '건설 취소', hint: '자원 75% 환불' },
      ];
      const products = BUILDINGS[b.type].produces;
      if (!products) return [];
      return [...products.map(t => prod(t, false)), { id: 'rally', label: '집결지', key: 'R' },
        ...(b.queue.length ? [{ ...cancel, label: '생산 취소' }] : [])];
    }
    const units = this.units;
    if (!units.length) return [];
    const list: Action[] = [
      { id: 'move', label: '이동', key: 'M' }, { id: 'stop', label: '정지', key: 'S' },
      { id: 'attackMove', label: '공격', key: 'A' }, { id: 'patrol', label: '순찰', key: 'P' },
      { id: 'hold', label: '사수', key: 'H' },
    ];
    if (this.workers.length) {
      const building = this.workers.some(u => u.order.kind === 'build');
      if (building) list.push({ ...cancel, label: '건설 중단' });
      else if (this.workers.some(u => u.carrying)) list.push({ id: 'return', label: '반납', key: 'C' });
      else list.push({ id: 'gather', label: '채집', key: 'G' });
      list.push({ id: 'repair', label: '수리', key: 'R' },
        { id: 'basic', label: '건설', key: 'B' }, { id: 'advanced', label: '고급 건설', key: 'V' });
    } else if (units.some(u => u.type === 'tank')) {
      list.push({ id: 'siege', label: units.some(u => u.sieged) ? '해제' : '시즈 모드', key: 'O' });
    }
    return list;
  }

  cancel() {
    if (this.hand) {
      this.hand = false;
      return;
    }
    if (this.mode !== 'normal') {
      this.clearMode();
      this.toast.until = 0;
      return;
    }
    const b = this.building;
    if (b && b.progress < 1) {
      if (this.g.cancelConstruction(b)) {
        if (!this.workers.length) {
          const w = this.closest(this.g.unitsOf(PLAYER).filter(u => u.type === 'scv' && u.order.kind !== 'build'), b);
          if (w) this.select([w.id]);
        }
        this.notify('건설 취소 · 자원 75% 환불');
      }
    } else if (b?.queue.length) this.cancelTrain(b, b.queue.length - 1);
    else {
      for (const u of this.workers) {
        if (u.order.kind !== 'build') continue;
        this.notify(u.order.target ? '공사 중단 · 공사장을 우클릭하면 재개합니다' : '건설 명령 취소');
        this.g.orderStop(u);
      }
    }
  }
  cancelTrain(b: Entity, index: number) {
    if (!this.active || b !== this.building || !b.queue[index]) return;
    this.g.cancelTrain(b, index);
    this.notify('생산 취소 · 자원 환불');
  }
  private available(type: string) {
    const s = BUILDINGS[type];
    if (s.requires && !this.g.hasBuilding(PLAYER, s.requires)) return nameOf(s.requires) + ' 완성이 필요합니다';
    const p = this.g.players[PLAYER];
    if (p.minerals < s.costM) return '미네랄 ' + (s.costM - Math.floor(p.minerals)) + ' 부족';
    if (p.gas < s.costG) return '가스 ' + (s.costG - Math.floor(p.gas)) + ' 부족';
    return '';
  }
  action(id: string, shift = false) {
    if (!this.active) return;
    const g = this.g;
    const b = this.building;
    if (id === 'cancel') return this.cancel();
    this.hand = false;
    if (id === 'basic' || id === 'advanced') {
      this.clearMode();
      this.mode = id;
    } else if (id.startsWith('build:')) {
      const type = id.slice(6);
      const error = this.available(type);
      if (error && !g.buildingsOf(PLAYER).some(e => e.type === type && e.progress < 1)) {
        this.clearMode();
        return this.notify(error, true);
      }
      this.toast.until = 0;
      this.mode = 'place';
      this.blueprint = type;
      this.queued = shift;
    } else if (id.startsWith('train:') && b) {
      const error = g.train(b, id.slice(6));
      if (error) this.notify(error, true);
    } else if (id === 'resume' && b) {
      const worker = this.closest(g.unitsOf(PLAYER).filter(u => u.type === 'scv' && u.order.kind !== 'build'), b);
      if (worker) g.commandRight([worker.id], b.x, b.y, b);
      else this.notify('건설할 일꾼이 없습니다', true);
    } else if (id in targets) {
      this.mode = id as Target;
      this.queued = shift;
    } else if (id === 'siege') {
      const deploy = !this.units.some(u => u.sieged);
      for (const u of this.units.filter(u => u.type === 'tank')) {
        g.orderStop(u);
        u.sieged = deploy;
      }
      this.notify(deploy ? '시즈 모드 · 이동하려면 O로 해제하세요' : '시즈 모드 해제');
    } else if (id === 'return') {
      for (const w of this.workers) if (w.carrying) {
        const drop = g.nearestDropoff(w);
        if (drop) g.issue(w, { kind: 'return', target: drop.id }, shift);
      }
    } else if (id === 'stop' || id === 'hold') {
      for (const u of this.units) g.issue(u, { kind: id === 'stop' ? 'idle' : 'hold' }, shift);
    }
  }

  key(e: KeyboardEvent) {
    const code = e.code || e.key;
    if (this.g.status !== 'playing') return;
    if (code === 'F10' || code === 'Pause' || (this.paused && code === 'Escape')) {
      if (!e.repeat) this.paused = !this.paused;
      this.resetPointer();
      e.preventDefault();
      return;
    }
    if (!this.active) return;
    if (code.startsWith('Arrow')) {
      e.preventDefault();
      this.keys.add(code);
      return;
    }
    const digit = code.match(/^(?:Digit|Numpad)(\d)$/);
    if (digit && !e.altKey) {
      e.preventDefault();
      if (!e.repeat) this.group(digit[1], e.ctrlKey || e.metaKey ? 'store' : e.shiftKey ? 'add' : 'recall');
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!/^(Key[A-Z]|Escape|F[234]|Backspace|Space|Period)$/.test(code)) return;
    e.preventDefault();
    if (e.repeat) return;
    this.lastKey.code = '';
    if (code === 'Escape') return this.cancel();
    if (code === 'Backspace') return this.base();
    if (code === 'Space') return this.alert();
    if (code === 'Period') return this.idle();
    if (/^F[234]$/.test(code)) {
      if (e.shiftKey) {
        this.locations.set(code, this.view.center);
        this.notify(code + ' 화면 위치 저장');
      } else {
        const point = this.locations.get(code);
        if (point) {
          this.view.centerOn(point);
          this.pointer = null;
        } else this.notify('Shift + ' + code + '로 화면을 먼저 저장하세요');
      }
      return;
    }
    const key = code.slice(-1);
    const item = this.actions().find(cmd => cmd.key === key);
    if (item) return this.action(item.id, e.shiftKey);
    if (this.mode === 'normal' && this.workers.length) {
      if (key === 'G') this.action('gather', e.shiftKey);
      if (key === 'C') this.action('return', e.shiftKey);
    }
    if (key === 'O' && this.units.some(u => u.type === 'tank')) this.action('siege');
  }

  private closest(units: Entity[], v: Vec) {
    const score = (u: Entity) => Math.hypot(u.x - v.x, u.y - v.y) + (u.order.kind === 'build' ? 3000 : 0);
    return units.sort((a, b) => score(a) - score(b))[0];
  }
  private site(v: Vec): Ghost {
    const g = this.g;
    const type = this.blueprint;
    const s = BUILDINGS[type];
    let bx = Math.round(v.x / TILE - s.w / 2);
    let by = Math.round(v.y / TILE - s.h / 2);
    // 간헐천이나 미완성 건물은 중앙 한 타일만 정확히 찍지 않아도 붙는다.
    const snap = g.entities.find(t => (t.type === type && t.owner === PLAYER && t.progress < 1 ||
      s.onGeyser && t.type === 'geyser' && g.map.isExplored(t.x, t.y)) &&
      Math.abs(t.x - v.x) <= s.w * TILE / 2 && Math.abs(t.y - v.y) <= s.h * TILE / 2);
    if (snap) ({ bx, by } = footprintOf(snap)!);
    const site = g.unfinished(PLAYER, type, bx, by);
    const ok = site ? !g.builder(site) : !this.available(type) && g.canPlace(type, bx, by, PLAYER);
    return { type, bx, by, ok };
  }

  target(v: Vec, shift: boolean, mini = false) {
    const g = this.g;
    const append = shift || this.queued;
    const t = mini ? null : g.entityAt(v.x, v.y);
    const { x, y } = v;
    const fail = (message: string) => this.notify(message, true);
    let color = '#82ffb0';
    if (this.placing) {
      this.lastTap = v;
      const { type, bx, by, ok } = this.site(v);
      const existing = g.unfinished(PLAYER, type, bx, by);
      if (!ok) return fail(existing ? '이미 건설 중입니다' : this.available(type) ||
        (BUILDINGS[type].onGeyser ? '녹색 가스 간헐천을 선택하세요' : '지형이나 건물과 겹치거나 미탐색 지역입니다'));
      const worker = this.closest(this.workers, v);
      if (!worker || !g.orderBuild(worker, type, bx, by, append)) return fail('건설할 일꾼을 선택하세요');
      this.toast.until = 0;
      if (append && worker.pending.length) this.notify('건설 예약 · ' + worker.pending.length);
    } else if (this.mode === 'gather') {
      const workers = this.workers;
      if (!t || !workers.length || !g.harvestable(workers[0], t)) return fail('미네랄이나 완성된 리파이너리를 선택하세요');
      for (const u of workers) g.issue(u, { kind: 'gather', target: t.id }, append);
    } else if (this.mode === 'repair') {
      if (t?.owner === PLAYER && t.progress < 1) g.commandRight(g.selection, x, y, t, append);
      else {
        const repairers = t && this.workers.filter(u => g.canRepair(u, t));
        if (!t || !repairers?.length) return fail('손상된 아군 기계나 건물을 선택하세요');
        for (const u of repairers) g.issue(u, { kind: 'repair', target: t.id }, append);
      }
    } else if (this.mode === 'move' || this.mode === 'attackMove' || this.mode === 'patrol') {
      if (this.mode === 'attackMove') color = '#ff796f';
      for (const u of this.units) {
        if (this.mode === 'attackMove' && t?.owner === ENEMY) g.issue(u, { kind: 'attack', target: t.id }, append);
        else g.issue(u, { kind: this.mode, x, y }, append);
      }
    } else {
      if (!g.selection.length) return;
      g.commandRight(g.selection, x, y, t, append);
      if (t?.owner === ENEMY) color = '#ff796f';
    }
    this.ping = { x, y, color, time: g.elapsed };
    this.clearMode();
  }

  right(v: Vec, shift: boolean, mini = false) {
    if (this.hand || this.mode !== 'normal') return this.cancel();
    this.target(v, shift, mini);
  }
  begin(v: Vec) {
    this.anchor = v;
    this.dragging = false;
  }
  end(v: Vec, e: PointerEvent, touch: boolean) {
    const a = this.anchor;
    if (!a) return;
    this.anchor = null;
    const drag = this.dragging;
    this.dragging = false;
    const g = this.g;
    const inside = (t: Entity) => t.x >= Math.min(a.x, v.x) && t.x <= Math.max(a.x, v.x) &&
      t.y >= Math.min(a.y, v.y) && t.y <= Math.max(a.y, v.y);
    if (this.placing || this.aim) {
      // HUD로 드래그를 끝낸 배치 명령은 화면 바깥에 건물을 짓지 않는다.
      const { cam, vw, vh } = this.view;
      if (v.x >= cam.x && v.y >= cam.y && v.x < cam.x + vw && v.y < cam.y + vh) this.target(v, e.shiftKey);
      return;
    }
    if (drag) {
      let picked = g.unitsOf(PLAYER).filter(inside);
      if (!picked.length) picked = g.buildingsOf(PLAYER).filter(inside).slice(0, 1);
      if (!picked.length && touch) return;
      const old = e.shiftKey && picked[0]?.kind === 'unit' ? this.units.map(u => u.id) : [];
      return this.select([...old, ...picked.map(u => u.id)]);
    }
    const t = g.entityAt(v.x, v.y);
    if (touch && (t?.owner !== PLAYER || (this.workers.length && t.type === 'refinery' && t.progress === 1))) {
      return this.target(v, false);
    }
    if (!t) {
      if (!e.shiftKey) this.select([]);
      return;
    }
    if (e.altKey && this.previous.has(t.id)) return this.select(this.previous.get(t.id)!);
    const now = performance.now();
    const same = e.ctrlKey || (this.lastClick.id === t.id && now - this.lastClick.time < 330);
    this.lastClick = { id: t.id, time: now };
    if (t.kind !== 'unit' || t.owner !== PLAYER) return this.select([t.id]);
    const ids = e.shiftKey ? this.units.map(u => u.id) : [];
    if ((same && !e.shiftKey) || e.ctrlKey) {
      const { cam, vw, vh } = this.view;
      const matches = g.unitsOf(PLAYER).filter(u => u.type === t.type && u.x >= cam.x && u.x <= cam.x + vw && u.y >= cam.y && u.y <= cam.y + vh);
      return this.select([...ids, ...matches.map(u => u.id)]);
    }
    this.select(ids.includes(t.id) ? ids.filter(id => id !== t.id) : [...ids, t.id]);
  }
}
