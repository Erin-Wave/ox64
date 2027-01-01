import { useRef, type RefObject } from 'react';
import { Crosshair, Hand, House, Minus, Pause, Plus, UserRoundSearch } from 'lucide-react';
import type { Controls } from './controls';
import { nameOf, UNITS } from './data';
import { unitTint } from './render';
import { PLAYER, type Entity } from './types';

interface Props {
  ctl: Controls;
  minimapRef: RefObject<HTMLCanvasElement>;
  minimapSize: number;
  onPause: () => void;
  refresh: () => void;
}

const fmtTime = (s: number) => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');

function Group({ ctl, code, refresh }: Pick<Props, 'ctl' | 'refresh'> & { code: string }) {
  const timer = useRef(0);
  const stored = useRef(false);
  const members = ctl.groups.get(code)?.filter(id => ctl.g.byId.has(id)) ?? [];
  const active = members.length > 0 && members.length === ctl.g.selection.length && members.every(id => ctl.g.selection.includes(id));
  return <button type="button" title={code + '번 부대 · 길게 눌러 지정 · 두 번 눌러 이동'} aria-pressed={active}
    onContextMenu={e => e.preventDefault()}
    onPointerDown={e => {
      if (e.button !== 0) return;
      stored.current = false;
      timer.current = window.setTimeout(() => {
        if (!ctl.active) return;
        ctl.group(code, 'store');
        stored.current = true;
        refresh();
      }, 450);
    }}
    onPointerUp={() => clearTimeout(timer.current)}
    onPointerCancel={() => clearTimeout(timer.current)}
    onPointerLeave={() => clearTimeout(timer.current)}
    onClick={e => {
      if (!stored.current && ctl.active) ctl.group(code, e.ctrlKey || e.metaKey ? 'store' : e.shiftKey ? 'add' : 'recall');
      stored.current = false;
      refresh();
    }}>
    {code}{members.length > 0 && <small>{members.length}</small>}
  </button>;
}

function info(ctl: Controls, e: Entity) {
  if (e.kind === 'resource') return '잔량 ' + e.amount;
  if (e.progress < 1) return (ctl.g.builder(e) ? '건설 중 ' : '건설 중단 ') + Math.floor(e.progress * 100) + '%';
  if (e.queue.length) return nameOf(e.queue[0].type) + ' 생산 중 · ' + Math.ceil(e.queue[0].left) + '초';
  if (e.sieged) return '시즈 모드';
  if (e.kind === 'building') return e.rally ? '집결지 지정됨' : '';
  const text = {
    idle: '대기', build: nameOf(e.order.buildType ?? '') + ' 건설', gather: '채집', return: '반납', hold: '사수',
    move: '이동', repair: '수리', attackMove: '공격 이동', attack: '공격', patrol: '순찰',
  }[e.order.kind];
  return text + (e.pending.length ? ' · 예약 ' + e.pending.length : '');
}

export default function Hud({ ctl, minimapRef, minimapSize, onPause, refresh }: Props) {
  // 모바일 브라우저가 드래그 직후 합성 click을 생략해도 첫 명령을 받는다.
  const lastTouch = useRef(-1000);
  function press(invoke: (shift: boolean) => void) {
    return {
      onPointerUp(e: React.PointerEvent<HTMLButtonElement>) {
        if (e.pointerType !== 'touch' || !e.isPrimary) return;
        const rect = e.currentTarget.getBoundingClientRect();
        if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) return;
        lastTouch.current = performance.now();
        invoke(e.shiftKey);
      },
      onClick(e: React.MouseEvent<HTMLButtonElement>) {
        if (!e.detail || performance.now() - lastTouch.current >= 480) invoke(e.shiftKey);
      },
    };
  }
  const g = ctl.g;
  const p = g.players[PLAYER];
  const selected = ctl.selected;
  const first = selected[0];
  const b = ctl.building;
  const counts = new Map<string, number>();
  for (const e of selected) counts.set(e.type, (counts.get(e.type) ?? 0) + 1);
  const title = [...counts.entries()].map(([type, n]) => nameOf(type) + (n > 1 ? ' ×' + n : '')).join(' · ');
  const actions = ctl.actions();
  const idle = g.unitsOf(PLAYER).filter(u => u.type === 'scv' && u.order.kind === 'idle').length;
  const toast = ctl.toast.until > performance.now() ? ctl.toast : null;
  const pausedAtCap = b?.queue.length && p.supplyUsed + UNITS[b.queue[0].type].supply > p.supplyMax;
  const zoom = (scale: number) => {
    ctl.view.zoomAt(ctl.view.zoom * scale);
    refresh();
  };

  return <>
    <div className="rts-top">
      <div className="rts-tools">
        <button title="일시정지 · 설정 (F10)" aria-label="일시정지" {...press(onPause)}><Pause /></button>
        <button title="본진 이동 (Backspace)" aria-label="본진 이동" {...press(() => ctl.base())}><House /></button>
        <button title="쉬는 일꾼 (.)" aria-label="쉬는 일꾼" {...press(() => ctl.idle())}><UserRoundSearch />{!!idle && <small>{idle}</small>}</button>
      </div>
      <div className="rts-stock">
        <span title="미네랄">◆ {Math.floor(p.minerals)}</span>
        <span title="가스">▲ {Math.floor(p.gas)}</span>
        <span title="인구" className={p.supplyUsed >= p.supplyMax ? 'warn' : ''}>{p.supplyUsed}/{p.supplyMax}</span>
        <span>{fmtTime(g.elapsed)}</span>
      </div>
    </div>
    <div className="rts-tools rts-view">
      <button title="화면 끌기" aria-label="화면 끌기" aria-pressed={ctl.hand} {...press(() => { ctl.hand = !ctl.hand; refresh(); })}><Hand /></button>
      <button title="확대" aria-label="확대" {...press(() => zoom(1.2))}><Plus /></button>
      <button title="축소" aria-label="축소" {...press(() => zoom(1 / 1.2))}><Minus /></button>
      <button title="최근 알림으로 이동 (Space)" aria-label="최근 알림으로 이동" className={g.lastAlert?.danger && g.elapsed - g.lastAlert.time < 5 ? 'danger' : ''} {...press(() => ctl.alert())}><Crosshair /></button>
    </div>
    <div className="rts-messages" role="status">
      {toast && <span className={toast.error ? 'danger' : ''}>{toast.text}</span>}
      {(ctl.prompt || ctl.hand) && <span className="rts-intent">{ctl.hand ? '화면 끌기 켜짐' : ctl.prompt}</span>}
    </div>
    <div className="rts-squads rts-tools" aria-label="부대 번호">
      {['1','2','3','4','5','6','7','8','9','0'].map(code => <Group key={code} code={code} ctl={ctl} refresh={refresh} />)}
    </div>
    <div className="rts-deck">
      <canvas ref={minimapRef} aria-label="미니맵" width={minimapSize} height={minimapSize} />
      <div className="rts-summary">
        {first ? <>
          <div className="rts-status">
            <b style={{ color: unitTint(first.type) }}>{title}</b>
            {first.kind !== 'resource' && selected.length === 1 && <>
              <span className="rts-health"><i style={{ width: Math.max(0, 100 * first.hp / first.maxHp) + '%' }} /></span>
              <span>{Math.ceil(first.hp)}/{first.maxHp}</span>
            </>}
            <span className={pausedAtCap ? 'warn' : ''}>{pausedAtCap ? '인구 부족 · 생산 대기' : info(ctl, first)}</span>
          </div>
          {b && b.queue.length > 0 && <div className="rts-queue">
            {b.queue.map((q, i) => <button key={i} title="눌러서 생산 취소" aria-label={nameOf(q.type) + ' 생산 취소 ' + (i + 1)}
              {...press(() => { ctl.cancelTrain(b, i); refresh(); })}>
              {nameOf(q.type).slice(0, 2)}<i style={{ width: 100 - q.left / q.total * 100 + '%' }} />
            </button>)}
          </div>}
          <p>{b?.progress != null && b.progress < 1 ? '공사장을 취소하면 자원의 75%를 돌려받습니다.' :
            b?.queue.length ? '생산 중인 유닛을 누르면 취소하고 자원을 돌려받습니다.' :
            ctl.workers.length ? 'B + S 디팟 · B + B 배럭 · B + R 리파이너리 · V + F 팩토리' :
            b ? '집결지는 전장이나 미니맵 우클릭으로 지정하세요.' : 'Shift로 연속 명령 · 부대 번호를 길게 눌러 저장'}</p>
        </> : <>
          <b>본진에서 시작하세요</b>
          <p>일꾼을 선택하고 B 다음 S를 눌러 디팟을 지으세요. 커맨드 센터에서는 S로 일꾼을 생산합니다.</p>
          <p>방향키 · 휠 드래그 · 미니맵으로 이동　/　F10 조작법</p>
        </>}
      </div>
      <div className="rts-commands">
        {actions.length === 0 && <p className="rts-tip">{first ? title : '일꾼이나 건물을 선택하세요'}</p>}
        {actions.map(item => <button key={item.id} title={item.hint || item.label} data-action={item.id}
          className={item.dim ? 'dim' : ''}
          {...press(shift => { ctl.action(item.id, shift); refresh(); })}>
          <span>{item.label}</span>
          {item.cost && <small>{item.cost}</small>}
          {item.key && <kbd>{item.key}</kbd>}
        </button>)}
      </div>
    </div>
  </>;
}
