import assert from 'node:assert/strict';
import { AI } from '../src/sc/ai';
import { Controls } from '../src/sc/controls';
import { Game } from '../src/sc/game';
import { PLAYER, TICK_MS, TICK_S, TILE } from '../src/sc/types';

// 반복해도 같은 지형과 같은 AI 결정을 검증한다. 이 스크립트의 Node 프로세스에만 적용된다.
let seed = 9707;
Math.random = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 0x100000000);
const key = (c: Controls, code: string, mods: Partial<KeyboardEvent> = {}) =>
  c.key({ code, key: '한', preventDefault() {}, ...mods } as KeyboardEvent);
const advance = (g: Game, seconds: number) => {
  for (let i = 0; i < seconds * 30; i++) g.update(TICK_MS);
};

{
  const c = new Controls(), { view: v, g, home } = c;
  v.resize(1920, 920, home);
  const initial = { ...v.cam };
  key(c, 'ShiftLeft');
  key(c, 'F2', { shiftKey: true });
  key(c, 'ArrowRight');
  c.update(40);
  c.keys.clear();
  assert.ok(v.cam.x > initial.x);
  key(c, 'F2');
  assert.deepEqual(v.cam, initial);
  const point = v.world(260, 230);
  v.zoomAt(v.zoom * 1.2, 260, 230);
  assert.ok(Math.abs(v.world(260, 230).x - point.x) < .01);
  g.selection = [c.home.id];
  key(c, 'Digit0', { ctrlKey: true });
  v.pan(700, 300);
  g.selection = [];
  key(c, 'Digit0');
  assert.deepEqual(g.selection, [c.home.id]);
  assert.equal(v.cam.x, 700);
  key(c, 'Digit0');
  assert.ok(v.cam.x < 700);
  key(c, 'KeyS');
  assert.equal(home.queue.length, 1);
  key(c, 'Escape');
  assert.equal(home.queue.length, 0);
  assert.equal(g.players[PLAYER].minerals, 200);
  key(c, 'KeyR');
  c.target({ x: 300, y: 1300 }, false);
  assert.equal(home.rally?.x, 300);
}

for (const [type, prefix, choice, x, y, cost] of [
  ['depot', 'B', 'S', 264, 1344, 100], ['refinery', 'B', 'R', 372, 1242, 100],
  ['barracks', 'B', 'B', 180, 1320, 150], ['cc', 'B', 'C', 264, 1344, 400],
  ['factory', 'V', 'F', 372, 1332, 200],
] as const) {
  const c = new Controls(), { g } = c, p = g.players[PLAYER];
  const workers = g.unitsOf(PLAYER);
  workers.forEach(u => g.orderStop(u));
  p.minerals = 600;
  p.gas = 100;
  if (type === 'factory') g.spawnBuilding('barracks', PLAYER, 5, 54, true);
  g.selection = [workers[0].id];
  const choose = () => {
    key(c, 'Key' + prefix);
    key(c, 'Key' + choice);
    assert.ok(c.placing, type);
  };
  const place = () => c.target({ x, y }, false);
  const site = () => g.buildingsOf(PLAYER).find(b => b.type === type && b.progress < 1)!;
  choose();
  key(c, 'Escape');
  assert.ok(!c.placing);
  choose();
  c.right({ x, y }, false);
  assert.ok(!c.placing);
  choose();
  place();
  key(c, 'Escape');
  advance(g, 1);
  assert.equal(p.minerals, 600);
  choose();
  place();
  advance(g, 5);
  const b = site();
  assert.ok(b && b.progress > 0, type + ' 착공');
  assert.equal(p.minerals, 600 - cost);
  const at = b.progress;
  key(c, 'Escape');
  advance(g, 2);
  assert.equal(b.progress, at);
  g.selection = [workers[1].id];
  c.right({ x: b.x, y: b.y }, false);
  advance(g, 6);
  assert.ok(b.progress > at, type + ' 공사 재개');
  assert.equal(p.minerals, 600 - cost);
  assert.equal(g.entityAt(b.x, b.y)?.id, b.id);
  g.selection = [b.id];
  key(c, 'Escape');
  assert.equal(p.minerals, 600 - cost + Math.floor(cost * .75));
  assert.equal(p.gas, type === 'factory' ? 75 : 100);
  assert.equal(g.cancelConstruction(b), false);
  assert.ok(!g.byId.has(b.id));
  assert.deepEqual(g.selection, [workers[1].id]);
  if (type === 'factory') p.gas += 25;
  choose();
  place();
  advance(g, 4);
  assert.ok(site() && site().id !== b.id, type + ' 같은 위치 재건');
  advance(g, 42);
  assert.ok(!site());
  if (type === 'refinery') assert.ok(p.gas > 100);
  console.log(type, '취소 · 중단 · 재개 · 환불 · 재건 OK');
}

{
  const c = new Controls(), { g } = c;
  const w = g.unitsOf(PLAYER)[0];
  g.selection = [w.id];
  g.orderStop(w);
  key(c, 'KeyM');
  c.target({ x: 336, y: 1344 }, false);
  c.right({ x: 216, y: 1344 }, true);
  assert.equal(w.pending.length, 1);
  advance(g, 7);
  assert.ok(Math.abs(w.x - 216) < 2);
  const home = c.home;
  home.hp -= 90;
  key(c, 'KeyR');
  c.target(home, false);
  advance(g, 7);
  assert.equal(home.hp, home.maxHp);
  const tank = g.spawnUnit('tank', PLAYER, 210, 1400);
  g.selection = [tank.id];
  key(c, 'KeyO');
  g.orderMove(tank, 200, 1300);
  assert.equal(tank.order.kind, 'idle');
  key(c, 'KeyO');
  key(c, 'KeyP');
  c.target({ x: 310, y: 1400 }, false);
  advance(g, 6);
  assert.equal(tank.order.kind, 'patrol');
  const marine = g.spawnUnit('marine', PLAYER, 150, 1350);
  const enemy = g.spawnUnit('marine', 1, 224, 1350);
  enemy.hp = 1;
  g.orderMove(marine, 445, 1350, true);
  advance(g, 8);
  assert.ok(!g.byId.has(enemy.id) && marine.x > 400, '교전 후 목적지까지 이동');
  console.log('화면 이동 · 부대 · 생산 · 예약 · 수리 · 시즈 · 순찰 · 공격 이동 OK');
}

for (let i = 0; i < 4; i++) {
  const g = new Game(), left = new AI(PLAYER), right = new AI();
  for (let n = 0; n < 30 * 600 && g.status === 'playing'; n++) {
    g.update(TICK_MS, () => { left.update(g, TICK_S); right.update(g, TICK_S); });
    if (n % 60 === 0) {
      for (const p of g.players) assert.ok(p.minerals >= 0 && p.gas >= 0);
      for (const e of g.entities) assert.ok(Number.isFinite(e.x / TILE + e.y / TILE + e.hp));
    }
  }
  console.log('AI 대전', i + 1, g.status, Math.floor(g.elapsed) + '초');
  assert.notEqual(g.status, 'playing');
}

// 실제 전투에서 일부 마린만 공격 이동 직후 대기로 돌아가던 상황을 재현한다.
seed = 958;
for (let n = 0; n < 8; n++) {
  const g = new Game(), opponent = new AI(1, true);
  for (const [type, x, y] of [
    ['depot', 10, 55], ['depot', 13, 52], ['depot', 4, 52], ['barracks', 6, 54], ['barracks', 14, 54],
  ] as const) g.spawnBuilding(type, PLAYER, x, y, true);
  const marines = [];
  for (const x of [180, 372]) {
    for (let i = 0; i < 4; i++) marines.push(g.spawnUnit('marine', PLAYER, x + (i % 2) * 20, 1368 + (i >> 1) * 18));
  }
  const advanceWithAI = (sec: number) => {
    for (let t = 0; t < sec * 30; t++) g.update(TICK_MS, () => opponent.update(g, TICK_S));
  };
  advanceWithAI(112);
  for (const u of marines) g.orderMove(u, 1264, 308, true);
  advanceWithAI(9);
  assert.ok(marines.every(u => u.y <= 1200), '맵 ' + n + ' 장거리 공격 이동');
}
console.log('장거리 공격 이동 8개 맵 × 8기 OK');
