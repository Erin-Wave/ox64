// ── 시뮬레이션 코어 ────────────────────────────────────────────────────────────
// 고정 틱(TICK_S)으로만 전진한다 — 렌더는 rAF 로 매 프레임 돌지만 시뮬은 누적 시간을 쪼개
// 항상 같은 간격으로 돌려야 프레임레이트에 따라 유닛 속도/공격속도가 달라지지 않는다.
import {
  CARRY_GAS,
  CARRY_MINERAL,
  ENEMY,
  GAS_TIME,
  GEYSER_AMOUNT,
  MAP_H,
  MAP_W,
  MINE_TIME,
  MINERAL_PATCH,
  NEUTRAL,
  PLAYER,
  SUPPLY_MAX,
  TICK_S,
  TILE,
  type Entity,
  type GameStatus,
  type Order,
  type PlayerState,
  type Tracer,
  type Vec,
} from './types';
import { BUILDINGS, REPAIR_RATE, SIEGE, UNITS, type BuildingSpec } from './data';
import { GameMap, footprintOf, tileCenter } from './map';
import { findPath } from './pathfind';

let nextId = 1;

export class Game {
  map = new GameMap();
  entities: Entity[] = [];
  byId = new Map<number, Entity>();
  players: PlayerState[] = [
    { minerals: 200, gas: 0, supplyUsed: 0, supplyMax: 0 },
    { minerals: 200, gas: 0, supplyUsed: 0, supplyMax: 0 },
  ];
  selection: number[] = [];
  tracers: Tracer[] = [];
  status: GameStatus = 'playing';
  elapsed = 0;
  /** 마지막으로 "일꾼이 자원을 반납한" 등 UI 로 알릴 만한 사건 */
  notice = '';
  lastAlert: (Vec & { time: number; danger: boolean }) | null = null;
  private attackedAt = -10;

  private alert(e: Entity, message: string, danger = false) {
    if (!danger && this.elapsed - this.attackedAt < 4) return;
    this.lastAlert = { x: e.x, y: e.y, time: this.elapsed, danger };
    this.notice = message;
  }

  private fogTimer = 0;
  private acc = 0;

  constructor() {
    for (const r of this.map.resources) {
      const s = r.type === 'geyser' ? BUILDINGS.refinery : { w: 1, h: 1 };
      const c = tileCenter(r.bx, r.by, s.w, s.h);
      const e = this.blank('resource', r.type, NEUTRAL, c.x, c.y);
      e.amount = r.type === 'geyser' ? GEYSER_AMOUNT : MINERAL_PATCH;
      e.radius = r.type === 'geyser' ? 26 : 12;
      this.add(e);
    }
    for (const owner of [PLAYER, ENEMY]) {
      const b = this.map.bases[owner];
      const cc = this.spawnBuilding('cc', owner, b.bx, b.by, true);
      // 시작 일꾼 — 커맨드 센터 아래쪽에 부채꼴로 배치하고 곧장 가까운 미네랄로 보낸다.
      const minerals = this.entities.filter(e => e.type === 'mineral' && Math.hypot(e.x - cc.x, e.y - cc.y) < TILE * 6)
        .sort((a, b) => a.x - b.x);
      for (let i = 0; i < 6; i++) {
        const ang = (Math.PI * (i + 0.5)) / 6 + (owner === PLAYER ? 0 : Math.PI);
        const u = this.spawnUnit('scv', owner, cc.x + Math.cos(ang) * 70, cc.y + Math.sin(ang) * 70);
        const m = minerals[owner === PLAYER ? 6 - i : i + 1] ?? this.nearestResource(u, 'mineral');
        if (m) this.orderGather(u, m);
      }
    }
    this.map.rebuildBlocked(this.entities);
    this.recalcSupply();
    this.map.updateFog(this.entities, PLAYER);
  }

  // ── 엔티티 생성 ──────────────────────────────────────────────
  private blank(kind: Entity['kind'], type: string, owner: number, x: number, y: number): Entity {
    return {
      id: nextId++,
      kind,
      type,
      owner,
      x,
      y,
      hp: 1,
      maxHp: 1,
      radius: 10,
      order: { kind: 'idle' },
      pending: [],
      path: [],
      cooldown: 0,
      carrying: 0,
      carryType: null,
      homeResource: null,
      mineTimer: 0,
      stuck: 0,
      lastX: x,
      lastY: y,
      progress: 1,
      buildLeft: 0,
      queue: [],
      rally: null,
      amount: 0,
    };
  }
  private add(e: Entity) {
    this.entities.push(e);
    this.byId.set(e.id, e);
  }

  spawnUnit(type: string, owner: number, x: number, y: number): Entity {
    const s = UNITS[type];
    const e = this.blank('unit', type, owner, x, y);
    e.hp = e.maxHp = s.hp;
    e.radius = s.radius;
    this.add(e);
    return e;
  }

  spawnBuilding(type: string, owner: number, bx: number, by: number, complete: boolean): Entity {
    const s = BUILDINGS[type];
    const c = tileCenter(bx, by, s.w, s.h);
    const e = this.blank('building', type, owner, c.x, c.y);
    e.maxHp = s.hp;
    e.hp = complete ? s.hp : Math.max(1, Math.round(s.hp * 0.1));
    e.progress = complete ? 1 : 0;
    e.buildLeft = complete ? 0 : s.buildTime;
    e.radius = (Math.max(s.w, s.h) * TILE) / 2;
    if (s.onGeyser) {
      const g = this.entities.find((r) => r.type === 'geyser' && Math.hypot(r.x - c.x, r.y - c.y) < TILE);
      if (g) {
        e.geyser = g.id;
        g.refinery = e.id;
      }
    }
    this.add(e);
    this.map.rebuildBlocked(this.entities);
    return e;
  }

  // ── 조회 헬퍼 ────────────────────────────────────────────────
  alive(): Entity[] {
    return this.entities;
  }
  unitsOf(owner: number): Entity[] {
    return this.entities.filter((e) => e.kind === 'unit' && e.owner === owner);
  }
  buildingsOf(owner: number): Entity[] {
    return this.entities.filter((e) => e.kind === 'building' && e.owner === owner);
  }
  countOf(owner: number, type: string): number {
    return this.entities.filter((e) => e.owner === owner && e.type === type).length;
  }
  hasBuilding(owner: number, type: string): boolean {
    return this.entities.some((e) => e.owner === owner && e.type === type && e.progress >= 1);
  }

  nearestResource(u: Entity, kind: 'mineral' | 'gas'): Entity | null {
    let best: Entity | null = null;
    let bd = Infinity;
    for (const e of this.entities) {
      if (kind === 'mineral') {
        if (e.type !== 'mineral' || e.amount <= 0) continue;
      } else {
        // 가스는 "완성된 내 리파이너리"에서만 캘 수 있다
        if (e.type !== 'refinery' || !this.harvestable(u, e)) continue;
      }
      const d = Math.hypot(e.x - u.x, e.y - u.y);
      if (d < bd) {
        bd = d;
        best = e;
      }
    }
    return best;
  }
  nearestDropoff(u: Entity): Entity | null {
    let best: Entity | null = null;
    let bd = Infinity;
    for (const e of this.entities) {
      if (e.kind !== 'building' || e.owner !== u.owner || e.progress < 1) continue;
      if (!BUILDINGS[e.type]?.dropoff) continue;
      const d = Math.hypot(e.x - u.x, e.y - u.y);
      if (d < bd) {
        bd = d;
        best = e;
      }
    }
    return best;
  }

  // ── 명령 ────────────────────────────────────────────────────
  private repath(u: Entity, tx: number, ty: number, reach = 0) {
    u.path = findPath(this.map.blocked, u.x, u.y, tx, ty, reach);
    u.stuck = 0;
  }

  /** Shift 예약은 대상 ID와 좌표만 저장하고 차례가 왔을 때 현재 지형에서 길을 찾는다. */
  issue(u: Entity, order: Order, append = false) {
    if (u.kind !== 'unit' || !this.byId.has(u.id)) return;
    if (u.sieged && !['attack', 'idle', 'hold'].includes(order.kind)) return;
    if (append && !['idle', 'hold'].includes(u.order.kind)) {
      if (u.pending.length < 8) u.pending.push(order);
      else if (u.owner === PLAYER) this.notice = '예약 명령은 최대 8개입니다';
      return;
    }
    u.pending.length = 0;
    this.startOrder(u, order);
  }

  private startOrder(u: Entity, o: Order) {
    const target = o.target ? this.byId.get(o.target) : undefined;
    u.path = [];
    u.mineTimer = 0;
    u.order = o;
    if ((o.target && !target) || (u.sieged && !['attack', 'idle', 'hold'].includes(o.kind))) {
      u.order = { kind: 'idle' };
      return;
    }
    if (o.kind === 'patrol') o.origin = { x: u.x, y: u.y };
    if (o.kind === 'gather' && target) {
      u.homeResource = target.id;
      // 건설 도중 들고 있던 자원을 새 채집물로 덮어쓰지 않는다.
      if (u.carrying && this.returnCargo(u)) return;
    }
    if (target && !u.sieged) {
      this.repath(u, target.x, target.y, target.radius + u.radius + 4);
    } else if (o.x != null && o.y != null) {
      const radius = o.buildType ? Math.max(BUILDINGS[o.buildType].w, BUILDINGS[o.buildType].h) * TILE / 2 + u.radius + 6 : 0;
      this.repath(u, o.x, o.y, radius);
    }
  }

  orderMove(u: Entity, x: number, y: number, attackMove = false) {
    this.issue(u, { kind: attackMove ? 'attackMove' : 'move', x, y });
  }
  orderAttack(u: Entity, target: Entity) {
    this.issue(u, { kind: 'attack', target: target.id });
  }
  orderStop(u: Entity) {
    this.issue(u, { kind: 'idle' });
  }
  orderHold(u: Entity) {
    this.issue(u, { kind: 'hold' });
  }
  orderGather(u: Entity, res: Entity) {
    if (UNITS[u.type]?.isWorker && this.harvestable(u, res)) this.issue(u, { kind: 'gather', target: res.id });
  }
  harvestable(u: Entity, res: Entity) {
    return (res.type === 'mineral' && res.amount > 0) ||
      (res.type === 'refinery' && res.owner === u.owner && res.progress === 1 &&
        (this.byId.get(res.geyser ?? -1)?.amount ?? 0) > 0);
  }
  returnCargo(u: Entity) {
    const drop = this.nearestDropoff(u);
    if (!u.carrying || !drop) return false;
    u.order = { kind: 'return', target: drop.id };
    this.repath(u, drop.x, drop.y, drop.radius + u.radius + 4);
    return true;
  }

  unfinished(owner: number, type: string, bx: number, by: number) {
    const s = BUILDINGS[type];
    const c = tileCenter(bx, by, s.w, s.h);
    return this.entities.find(e => e.owner === owner && e.type === type && e.progress < 1 && e.x === c.x && e.y === c.y);
  }

  builder(site: Entity) {
    return this.entities.find(u => u.order.kind === 'build' && u.order.target === site.id);
  }

  orderBuild(u: Entity, type: string, bx: number, by: number, append = false): boolean {
    const s = BUILDINGS[type];
    if (!s || !UNITS[u.type]?.isWorker || !this.byId.has(u.id)) return false;
    const site = this.unfinished(u.owner, type, bx, by);
    if (!site && !this.canPlace(type, bx, by, u.owner)) return false;
    const c = tileCenter(bx, by, s.w, s.h);
    this.issue(u, { kind: 'build', buildType: type, bx, by, ...c, target: site?.id }, append);
    return true;
  }

  /** 건물 취소는 착공 후에만 75% 환불한다. 칸과 간헐천을 같은 입력 안에서 해제한다. */
  cancelConstruction(site: Entity) {
    if (site.kind !== 'building' || site.progress >= 1 || site.hp <= 0 || !this.byId.has(site.id)) return false;
    const p = this.players[site.owner];
    const s = BUILDINGS[site.type];
    p.minerals += Math.floor(s.costM * 0.75);
    p.gas += Math.floor(s.costG * 0.75);
    let freed: Entity | undefined;
    for (const u of this.entities) {
      if (u.order.kind === 'build' && u.order.target === site.id) {
        this.orderStop(u);
        freed = u;
      }
      if (u.pending.length) u.pending = u.pending.filter(o => o.target !== site.id);
    }
    this.remove(site, this.entities.indexOf(site));
    this.map.rebuildBlocked(this.entities);
    if (this.selection.includes(site.id)) this.selection = freed ? [freed.id] : [];
    return true;
  }

  private remove(e: Entity, index: number) {
    if (e.geyser) {
      const gas = this.byId.get(e.geyser);
      if (gas?.refinery === e.id) gas.refinery = undefined;
    }
    this.byId.delete(e.id);
    this.entities.splice(index, 1);
  }

  /** 건물 배치가 가능한 자리인지 — 지형/다른 건물/자원과 겹치면 안 된다.
   * 리파이너리만은 예외로 **가스 간헐천 위에 정확히 겹쳐야** 놓을 수 있다. */
  canPlace(type: string, bx: number, by: number, owner: number): boolean {
    const s = BUILDINGS[type];
    if (!s) return false;
    if (s.onGeyser) {
      return this.entities.some(e => {
        if (e.type !== 'geyser' || e.refinery || !e.amount || (owner === PLAYER && !this.map.isExplored(e.x, e.y))) return false;
        const f = footprintOf(e)!;
        return f.bx === bx && f.by === by;
      });
    }
    for (let ty = by; ty < by + s.h; ty++) {
      for (let tx = bx; tx < bx + s.w; tx++) {
        if (this.map.isBlockedTile(tx, ty)) return false;
        // 안개 속(한 번도 못 본 곳)에는 지을 수 없다
        if (owner === PLAYER && !this.map.explored[ty * MAP_W + tx]) return false;
      }
    }
    return true;
  }

  canAfford(owner: number, costM: number, costG: number): boolean {
    const p = this.players[owner];
    return p.minerals >= costM && p.gas >= costG;
  }
  pay(owner: number, costM: number, costG: number) {
    this.players[owner].minerals -= costM;
    this.players[owner].gas -= costG;
  }

  /** 건물에 유닛 생산을 예약한다. 자원/인구/선행 건물을 여기서 전부 검사한다. */
  train(b: Entity, type: string): string | null {
    const s = UNITS[type];
    const bs = BUILDINGS[b.type];
    if (!s || !bs?.produces?.includes(type)) return '여기서 뽑을 수 없는 유닛입니다';
    if (b.progress < 1) return '건설이 끝나지 않았습니다';
    if (b.queue.length >= 5) return '생산 대기열이 가득 찼습니다';
    if (s.requires && !this.hasBuilding(b.owner, s.requires)) return `${BUILDINGS[s.requires].name}가 필요합니다`;
    const p = this.players[b.owner];
    const reserved = this.buildingsOf(b.owner).reduce((sum, e) => sum + (e.queue.length ? UNITS[e.queue[0].type].supply : 0), 0);
    if (!b.queue.length && p.supplyUsed + reserved + s.supply > p.supplyMax) return '인구가 부족합니다 (서플라이 디팟을 지으세요)';
    if (!this.canAfford(b.owner, s.costM, s.costG)) return '자원이 부족합니다';
    this.pay(b.owner, s.costM, s.costG);
    b.queue.push({ type, left: s.buildTime, total: s.buildTime });
    return null;
  }
  cancelTrain(b: Entity, index: number) {
    const item = b.queue[index];
    if (!item) return;
    const s = UNITS[item.type];
    this.players[b.owner].minerals += s.costM;
    this.players[b.owner].gas += s.costG;
    b.queue.splice(index, 1);
  }

  // ── 메인 루프 ───────────────────────────────────────────────
  /** 실제 경과 시간을 받아 고정 틱으로 쪼개 돌린다. 탭 전환 등으로 큰 값이 들어와도
   * 한 프레임에 몰아서 수십 틱을 돌지 않도록 상한을 둔다(그래야 갑자기 게임이 순간이동하지 않음). */
  update(dtMs: number, onTick?: (g: Game) => void) {
    if (this.status !== 'playing') return;
    this.acc = Math.min(this.acc + dtMs, 250);
    while (this.acc >= TICK_S * 1000) {
      this.acc -= TICK_S * 1000;
      this.tick();
      onTick?.(this);
      if (this.status !== 'playing') break;
    }
  }

  private tick() {
    this.elapsed += TICK_S;
    for (const e of this.entities) {
      if (e.kind === 'unit') this.tickUnit(e);
      else if (e.kind === 'building') this.tickBuilding(e);
    }
    // 죽은 것 정리
    let removedBuilding = false;
    for (let i = this.entities.length - 1; i >= 0; i--) {
      const e = this.entities[i];
      const dead = e.kind === 'resource' ? e.amount <= 0 && e.type === 'mineral' : e.hp <= 0;
      if (!dead) continue;
      if (e.kind === 'building') removedBuilding = true;
      if (e.kind === 'resource') removedBuilding = true;
      this.remove(e, i);
    }
    if (removedBuilding) this.map.rebuildBlocked(this.entities);
    this.selection = this.selection.filter((id) => this.byId.has(id));

    for (let i = this.tracers.length - 1; i >= 0; i--) {
      this.tracers[i].life -= TICK_S;
      if (this.tracers[i].life <= 0) this.tracers.splice(i, 1);
    }

    this.recalcSupply();
    this.fogTimer -= TICK_S;
    if (this.fogTimer <= 0) {
      this.fogTimer = 0.2; // 매 틱 돌릴 필요는 없다(0.2초면 체감상 즉각적)
      this.map.updateFog(this.entities, PLAYER);
    }
    this.checkEnd();
  }

  private recalcSupply() {
    for (const owner of [PLAYER, ENEMY]) {
      let used = 0;
      let max = 0;
      for (const e of this.entities) {
        if (e.owner !== owner) continue;
        if (e.kind === 'unit') used += UNITS[e.type]?.supply ?? 0;
        else if (e.kind === 'building' && e.progress >= 1) max += BUILDINGS[e.type]?.supply ?? 0;
      }
      this.players[owner].supplyUsed = used;
      this.players[owner].supplyMax = Math.min(max, SUPPLY_MAX);
    }
  }

  private checkEnd() {
    const pAlive = this.entities.some(e => e.owner === PLAYER && e.kind === 'building');
    const eAlive = this.entities.some(e => e.owner === ENEMY && e.kind === 'building');
    if (!eAlive) this.status = 'won';
    else if (!pAlive) this.status = 'lost';
  }

  // ── 건물 틱 ────────────────────────────────────────────────
  private tickBuilding(b: Entity) {
    if (b.progress < 1) return; // 건설은 일꾼이 진행시킨다(tickUnit 의 build 처리)
    const item = b.queue[0];
    if (!item) return;
    const p = this.players[b.owner];
    if (p.supplyUsed + UNITS[item.type].supply > p.supplyMax) return;
    item.left -= TICK_S;
    if (item.left > 0) return;
    b.queue.shift();
    p.supplyUsed += UNITS[item.type].supply;
    const s = BUILDINGS[b.type];
    // 건물 아래쪽(랠리 방향)으로 살짝 밀어 내보낸다 — 건물 위에 겹쳐 나오면 끼어 보인다.
    const out = this.freeSpotNear(b.x, b.y + ((s?.h ?? 2) * TILE) / 2 + 18);
    const u = this.spawnUnit(item.type, b.owner, out.x, out.y);
    if (u.owner === PLAYER) this.alert(u, UNITS[item.type].name + ' 생산 완료');
    if (b.rally) {
      // 랠리가 자원이면 바로 채집을 시킨다(원작에서 미네랄에 랠리 찍는 감각)
      const res = this.entities.find(
        (e) => this.harvestable(u, e) && Math.hypot(e.x - b.rally!.x, e.y - b.rally!.y) < e.radius + 6,
      );
      if (res && UNITS[u.type]?.isWorker) this.orderGather(u, res);
      else this.orderMove(u, b.rally.x, b.rally.y);
    } else if (UNITS[u.type]?.isWorker) {
      const m = this.nearestResource(u, 'mineral');
      if (m) this.orderGather(u, m);
    }
  }

  private freeSpotNear(x: number, y: number): Vec {
    for (let r = 0; r < 8; r++) {
      for (let a = 0; a < 8; a++) {
        const ang = (a / 8) * Math.PI * 2;
        const nx = x + Math.cos(ang) * r * TILE;
        const ny = y + Math.sin(ang) * r * TILE;
        if (!this.map.isBlockedTile(Math.floor(nx / TILE), Math.floor(ny / TILE)) &&
          !this.entities.some(e => e.kind === 'unit' && Math.hypot(e.x - nx, e.y - ny) < e.radius + 7)) return { x: nx, y: ny };
      }
    }
    return { x, y };
  }

  // ── 유닛 틱 ────────────────────────────────────────────────
  private tickUnit(u: Entity) {
    if (u.cooldown > 0) u.cooldown -= TICK_S;
    const spec = u.sieged ? { ...UNITS[u.type], ...SIEGE } : UNITS[u.type];
    const o = u.order;

    if (o.kind === 'idle' && u.pending.length) {
      this.startOrder(u, u.pending.shift()!);
      return;
    }

    switch (o.kind) {
      case 'idle':
      case 'hold': {
        const t = this.acquireTarget(u, spec.range + u.radius);
        if (t) this.tryShoot(u, t);
        break;
      }
      case 'move':
        this.stepPath(u, spec.speed);
        if (!u.path.length) u.order = { kind: 'idle' };
        break;
      case 'patrol':
      case 'attackMove': {
        const t = this.acquireTarget(u, Math.max(spec.range + u.radius, spec.sight * .6));
        if (t) {
          o.engaged = true;
          if (this.dist(u, t) <= spec.range + t.radius) {
            u.path = [];
            this.tryShoot(u, t);
          } else this.stepToward(u, t, spec.speed);
          break;
        }
        // 교전 중 적을 추적하던 경로를 버리고 원래 목적지까지 마저 진행한다.
        if (o.engaged) {
          o.engaged = false;
          this.repath(u, o.x!, o.y!);
        }
        this.stepPath(u, spec.speed);
        if (!u.path.length) {
          if (o.kind === 'patrol' && o.origin && !u.pending.length) {
            const next = o.origin;
            o.origin = { x: o.x!, y: o.y! };
            o.x = next.x;
            o.y = next.y;
            this.repath(u, next.x, next.y);
            if (!u.path.length) u.order = { kind: 'idle' };
          } else u.order = { kind: 'idle' };
        }
        break;
      }
      case 'attack': {
        const t = o.target ? this.byId.get(o.target) : undefined;
        if (!t || t.hp <= 0 || (u.sieged && (this.dist(u, t) > spec.range + t.radius || this.dist(u, t) < SIEGE.minimum))) {
          u.order = { kind: 'idle' };
          u.path = [];
        } else if (this.dist(u, t) <= spec.range + t.radius) {
          u.path = [];
          this.tryShoot(u, t);
        } else this.stepToward(u, t, spec.speed);
        break;
      }
      case 'repair': {
        const t = this.byId.get(o.target!);
        if (!t || t.hp <= 0 || t.hp >= t.maxHp || t.owner !== u.owner) {
          u.order = { kind: 'idle' };
          break;
        }
        if (this.dist(u, t) > t.radius + 6) {
          this.stepToward(u, t, spec.speed);
          break;
        }
        u.path = [];
        const cost = BUILDINGS[t.type] ?? UNITS[t.type];
        const hp = Math.min(REPAIR_RATE * TICK_S, t.maxHp - t.hp);
        const m = cost.costM * hp / (4 * t.maxHp);
        const gas = cost.costG * hp / (4 * t.maxHp);
        if (!this.canAfford(u.owner, m, gas)) {
          u.order = { kind: 'idle' };
          if (u.owner === PLAYER) this.notice = '수리 자원이 부족합니다';
          break;
        }
        this.pay(u.owner, m, gas);
        t.hp += hp;
        break;
      }
      case 'gather':
        this.tickGather(u);
        break;
      case 'return':
        this.tickReturn(u);
        break;
      case 'build':
        this.tickBuild(u);
        break;
    }

    this.separate(u);
    // 이동 명령이 있는데 실제로 거의 안 움직였으면 길을 다시 찾는다(다른 유닛/새 건물에 막힘)
    if (u.path.length > 0) {
      const moved = Math.hypot(u.x - u.lastX, u.y - u.lastY);
      u.stuck = moved < spec.speed * TICK_S * 0.25 ? u.stuck + 1 : 0;
      if (u.stuck > 18) {
        const dest = u.path[u.path.length - 1];
        this.repath(u, dest.x, dest.y);
        u.stuck = 0;
      }
    }
    u.lastX = u.x;
    u.lastY = u.y;
  }

  private dist(a: Entity, b: Entity) {
    return Math.hypot(a.x - b.x, a.y - b.y) - a.radius;
  }

  /** 사거리/시야 안의 가장 가까운 적. 건물보다 유닛을 우선한다(원작의 자동 교전 감각). */
  private acquireTarget(u: Entity, range: number): Entity | null {
    let best: Entity | null = null;
    let bd = Infinity;
    for (const e of this.entities) {
      if (e.owner === u.owner || e.owner === NEUTRAL || e.hp <= 0) continue;
      const d = Math.hypot(e.x - u.x, e.y - u.y) - e.radius;
      if (d > range || (u.sieged && this.dist(u, e) < SIEGE.minimum)) continue;
      const score = d + (e.kind === 'building' ? 220 : 0);
      if (score < bd) {
        bd = score;
        best = e;
      }
    }
    return best;
  }

  private tryShoot(u: Entity, t: Entity) {
    const spec = u.sieged ? SIEGE : UNITS[u.type];
    if (this.dist(u, t) > spec.range + t.radius) return;
    if (u.cooldown > 0) return;
    u.cooldown = spec.cooldown;
    this.damage(t, spec.dmg, u.owner);
    if (spec.splash) {
      for (const e of this.entities) {
        if (e === t || e.owner === u.owner || e.owner === NEUTRAL || e.hp <= 0) continue;
        if (Math.hypot(e.x - t.x, e.y - t.y) <= spec.splash) this.damage(e, spec.dmg * 0.5, u.owner);
      }
    }
    if (spec.range > TILE) {
      this.tracers.push({ x1: u.x, y1: u.y, x2: t.x, y2: t.y, life: 0.09, color: u.owner === PLAYER ? '#bfe4ff' : '#ffcaca' });
    }
  }

  private damage(t: Entity, amount: number, from: number) {
    if (t.kind === 'resource') return;
    t.hp -= amount;
    if (t.owner === PLAYER && this.elapsed - this.attackedAt > 6) {
      this.attackedAt = this.elapsed;
      this.alert(t, '공격받고 있습니다', true);
    }
    // 맞은 유닛이 놀고 있었다면 반격하러 움직인다(가만히 맞고만 있지 않게)
    if (t.kind === 'unit' && t.order.kind === 'idle' && !UNITS[t.type]?.isWorker) {
      const attacker = this.entities.find((e) => e.owner === from && e.kind === 'unit' && Math.hypot(e.x - t.x, e.y - t.y) < UNITS[t.type].sight);
      if (attacker) this.orderAttack(t, attacker);
    }
  }

  // ── 이동 ────────────────────────────────────────────────────
  private stepPath(u: Entity, speed: number) {
    if (u.path.length === 0) return;
    const wp = u.path[0];
    const dx = wp.x - u.x;
    const dy = wp.y - u.y;
    const d = Math.hypot(dx, dy);
    const step = speed * TICK_S;
    if (d <= step) {
      u.x = wp.x;
      u.y = wp.y;
      u.path.shift();
      return;
    }
    u.x += (dx / d) * step;
    u.y += (dy / d) * step;
  }
  private stepToward(u: Entity, t: Entity, speed: number) {
    // 목표가 움직였으면 길을 다시 잡는다(계속 새로 잡으면 비싸므로 거리로 판단)
    const last = u.path[u.path.length - 1];
    if (!last || Math.hypot(last.x - t.x, last.y - t.y) > Math.max(TILE * 2, t.radius + u.radius + 5)) {
      this.repath(u, t.x, t.y, t.radius + u.radius + 4);
    }
    if (u.path.length === 0) {
      const dx = t.x - u.x;
      const dy = t.y - u.y;
      const d = Math.hypot(dx, dy) || 1;
      u.x += (dx / d) * speed * TICK_S;
      u.y += (dy / d) * speed * TICK_S;
      return;
    }
    this.stepPath(u, speed);
  }

  /** 유닛끼리 겹치지 않게 서로 살짝 밀어낸다. 길찾기에서 유닛을 장애물로 넣지 않는 대신
   * 이 분리력만으로 뭉침을 푼다 — 그래야 부대 이동이 서로를 막고 멈추는 일이 없다. */
  private separate(u: Entity) {
    let px = 0;
    let py = 0;
    for (const e of this.entities) {
      if (e === u || e.kind !== 'unit') continue;
      const dx = u.x - e.x;
      const dy = u.y - e.y;
      const d2 = dx * dx + dy * dy;
      const min = u.radius + e.radius;
      if (d2 >= min * min) continue;
      // 동일한 출구·집결점에서 정확히 겹친 유닛도 양쪽으로 갈라지게 한다.
      if (d2 === 0) {
        const dir = u.id > e.id ? 1 : -1;
        if ((u.id + e.id) % 2) px += dir;
        else py += dir;
        continue;
      }
      const d = Math.sqrt(d2) || 0.01;
      const push = (min - d) / min;
      px += (dx / d) * push;
      py += (dy / d) * push;
    }
    if (px || py) {
      u.x += px * 26 * TICK_S;
      u.y += py * 26 * TICK_S;
    }
    // 건물/지형 안으로 파고들지 않게 되민다
    const tx = Math.floor(u.x / TILE);
    const ty = Math.floor(u.y / TILE);
    if (this.map.isBlockedTile(tx, ty)) {
      const cx = (tx + 0.5) * TILE;
      const cy = (ty + 0.5) * TILE;
      const dx = u.x - cx;
      const dy = u.y - cy;
      if (Math.abs(dx) > Math.abs(dy)) u.x += Math.sign(dx || 1) * 40 * TICK_S * 3;
      else u.y += Math.sign(dy || 1) * 40 * TICK_S * 3;
    }
    u.x = Math.max(TILE, Math.min(u.x, (MAP_W - 1) * TILE));
    u.y = Math.max(TILE, Math.min(u.y, (MAP_H - 1) * TILE));
  }

  // ── 자원 채집 ──────────────────────────────────────────────
  private tickGather(u: Entity) {
    const spec = UNITS[u.type];
    let res = u.order.target ? this.byId.get(u.order.target) : undefined;
    // 캐던 덩이가 사라졌으면 근처 다른 자원으로 알아서 옮겨간다
    if (!res || !this.harvestable(u, res)) {
      const next = this.nearestResource(u, u.carryType === 'gas' ? 'gas' : 'mineral') ?? this.nearestResource(u, 'mineral');
      if (!next) {
        u.order = { kind: 'idle' };
        return;
      }
      u.order = { kind: 'gather', target: next.id };
      u.homeResource = next.id;
      this.repath(u, next.x, next.y, next.radius + u.radius + 4);
      res = next;
    }
    const d = Math.hypot(res.x - u.x, res.y - u.y);
    if (d > res.radius + u.radius + 4) {
      if (u.path.length === 0) this.repath(u, res.x, res.y, res.radius + u.radius + 4);
      this.stepPath(u, spec.speed);
      return;
    }
    u.path = [];
    const isGas = res.type === 'refinery';
    u.mineTimer += TICK_S;
    if (u.mineTimer < (isGas ? GAS_TIME : MINE_TIME)) return;
    u.mineTimer = 0;
    if (isGas) {
      const geyser = res.geyser ? this.byId.get(res.geyser) : undefined;
      const take = Math.min(CARRY_GAS, geyser?.amount ?? CARRY_GAS);
      if (geyser) geyser.amount -= take;
      u.carrying = take;
      u.carryType = 'gas';
    } else {
      const take = Math.min(CARRY_MINERAL, res.amount);
      res.amount -= take;
      u.carrying = take;
      u.carryType = 'mineral';
    }
    const drop = this.nearestDropoff(u);
    if (!drop) {
      u.order = { kind: 'idle' };
      return;
    }
    u.order = { kind: 'return', target: drop.id };
    this.repath(u, drop.x, drop.y, drop.radius + u.radius + 4);
  }

  private tickReturn(u: Entity) {
    const spec = UNITS[u.type];
    let drop = u.order.target ? this.byId.get(u.order.target) : undefined;
    if (!drop || drop.hp <= 0) {
      drop = this.nearestDropoff(u) ?? undefined;
      if (!drop) {
        u.order = { kind: 'idle' };
        return;
      }
      u.order = { kind: 'return', target: drop.id };
      this.repath(u, drop.x, drop.y, drop.radius + u.radius + 4);
    }
    if (Math.hypot(drop.x - u.x, drop.y - u.y) > drop.radius + u.radius + 4) {
      if (u.path.length === 0) this.repath(u, drop.x, drop.y, drop.radius + u.radius + 4);
      this.stepPath(u, spec.speed);
      return;
    }
    const p = this.players[u.owner];
    if (u.carryType === 'gas') p.gas += u.carrying;
    else p.minerals += u.carrying;
    u.carrying = 0;
    u.carryType = null;
    if (u.pending.length) {
      u.order = { kind: 'idle' };
      return;
    }
    // 캐던 자리로 자동 복귀 — 이게 없으면 일꾼이 한 번 나르고 멈춰서 계속 재지시해야 한다.
    const back = u.homeResource ? this.byId.get(u.homeResource) : undefined;
    const target = back && (back.type !== 'mineral' || back.amount > 0) ? back : this.nearestResource(u, 'mineral');
    if (!target) {
      u.order = { kind: 'idle' };
      return;
    }
    u.homeResource = target.id;
    u.order = { kind: 'gather', target: target.id };
    this.repath(u, target.x, target.y, target.radius + u.radius + 4);
  }

  // ── 건설 ────────────────────────────────────────────────────
  private tickBuild(u: Entity) {
    const o = u.order;
    const s = BUILDINGS[o.buildType!];
    const fail = (msg: string) => {
      u.order = { kind: 'idle' };
      u.path = [];
      if (u.owner === PLAYER) this.notice = msg;
    };
    const site = o.target ? this.byId.get(o.target) : this.unfinished(u.owner, s.id, o.bx!, o.by!);
    // 파괴·취소된 공사장과 같은 자리에 새 건물을 자동 결제하지 않는다.
    if (o.target && (!site || site.progress === 1 || site.hp <= 0)) return fail('공사가 종료됐습니다');
    if (site) {
      const other = this.builder(site);
      if (other && other !== u) return fail('이미 다른 일꾼이 건설 중입니다');
      o.target = site.id;
    }
    const reach = Math.max(s.w, s.h) * TILE / 2 + u.radius + 6;
    if (Math.hypot(o.x! - u.x, o.y! - u.y) > reach) {
      if (!u.path.length) this.repath(u, o.x!, o.y!, reach);
      if (!u.path.length) return fail('일꾼이 접근할 수 없는 위치입니다');
      this.stepPath(u, UNITS[u.type].speed);
      return;
    }
    u.path = [];
    if (!site) {
      if (!this.canPlace(s.id, o.bx!, o.by!, u.owner)) return fail('다른 건물이나 자원과 겹칩니다');
      if (s.requires && !this.hasBuilding(u.owner, s.requires)) return fail(BUILDINGS[s.requires].name + ' 건설이 필요합니다');
      if (!this.canAfford(u.owner, s.costM, s.costG)) return fail('착공할 자원이 부족합니다');
      this.pay(u.owner, s.costM, s.costG);
      o.target = this.spawnBuilding(s.id, u.owner, o.bx!, o.by!, false).id;
      // 바로 아래에 지을 때 완성될 건물 속에 일꾼이 갇히지 않도록 한다.
      for (const unit of this.entities) {
        if (unit.kind !== 'unit') continue;
        if (unit.x >= o.bx! * TILE && unit.x < (o.bx! + s.w) * TILE && unit.y >= o.by! * TILE && unit.y < (o.by! + s.h) * TILE) {
          const spot = this.freeSpotNear(unit.x, unit.y);
          unit.x = spot.x;
          unit.y = spot.y;
        }
      }
      return;
    }
    site.buildLeft = Math.max(0, site.buildLeft - TICK_S);
    site.progress = 1 - site.buildLeft / s.buildTime;
    site.hp = Math.min(site.maxHp, site.hp + .9 * site.maxHp * TICK_S / s.buildTime);
    if (site.buildLeft === 0) {
      if (site.owner === PLAYER) this.alert(site, s.name + ' 완성');
      u.order = { kind: 'idle' };
      if (!u.pending.length) {
        const resource = s.onGeyser ? site : this.nearestResource(u, 'mineral');
        if (resource) this.orderGather(u, resource);
      }
    }
  }

  canRepair(u: Entity, t: Entity) {
    return u.owner === t.owner && u !== t && t.progress === 1 && t.hp < t.maxHp &&
      (t.kind === 'building' || t.type === 'scv' || t.type === 'tank');
  }

  /** 우클릭은 건설 재개 → 자원 반납·채집 → 수리 → 이동 순으로 처리한다. */
  commandRight(ids: number[], wx: number, wy: number, target: Entity | null, append = false) {
    const active = ids.map(id => this.byId.get(id)).filter((e): e is Entity => e?.owner === PLAYER);
    const worker = active.find(e => UNITS[e.type]?.isWorker);
    if (worker && target?.owner === PLAYER && target.progress < 1) {
      const f = footprintOf(target)!;
      if (!this.builder(target)) this.orderBuild(worker, target.type, f.bx, f.by, append);
      else this.notice = '이미 건설 중입니다';
      return;
    }
    if (worker && target?.type === 'geyser') {
      this.notice = '가스 위에 리파이너리를 지으세요 (B → R)';
      return;
    }
    for (const u of active) {
      if (u.kind === 'building') {
        if (BUILDINGS[u.type].produces) u.rally = { x: wx, y: wy };
        continue;
      }
      const scv = UNITS[u.type]?.isWorker;
      if (target && target.owner === ENEMY) this.issue(u, { kind: 'attack', target: target.id }, append);
      else if (scv && target && this.harvestable(u, target)) this.issue(u, { kind: 'gather', target: target.id }, append);
      else if (scv && target?.owner === PLAYER && u.carrying && target.type === 'cc' && target.progress === 1) {
        this.issue(u, { kind: 'return', target: target.id }, append);
      } else if (scv && target && this.canRepair(u, target)) this.issue(u, { kind: 'repair', target: target.id }, append);
      else this.issue(u, { kind: 'move', x: wx, y: wy }, append);
    }
  }

  entityAt(wx: number, wy: number): Entity | null {
    let best: Entity | null = null;
    let bd = Infinity;
    for (const e of this.entities) {
      // 안 보이는 곳의 적은 클릭할 수 없다(안개 뒤를 찍어서 공격 못 하게)
      if (e.owner !== PLAYER && e.kind !== 'resource' && !this.map.isVisible(e.x, e.y)) continue;
      if (e.kind === 'resource' && !this.map.isExplored(e.x, e.y)) continue;
      if (e.type === 'geyser' && e.refinery) continue;
      const r = e.radius + 4;
      if (e.kind === 'building' || e.type === 'geyser') {
        const f = footprintOf(e)!;
        if (Math.abs(wx - e.x) > f.w * TILE / 2 || Math.abs(wy - e.y) > f.h * TILE / 2) continue;
        if (!best || best.kind !== 'unit') best = e;
        continue;
      }
      const d = Math.hypot(e.x - wx, e.y - wy);
      if (d <= r && d < bd) {
        bd = d;
        best = e;
      }
    }
    return best;
  }
}

export function buildingSpec(type: string): BuildingSpec | undefined {
  return BUILDINGS[type];
}
