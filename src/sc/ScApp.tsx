import { Component, useReducer, useEffect, useRef, useState, type ReactNode } from 'react';
import { Cover, GameBar } from '@/arcade/Arcade';
import { Flag, Keyboard, Play, Smartphone, Trophy } from 'lucide-react';
import './rts.css';
import { Controls } from './controls';
import { bindInput } from './input';
import { AI } from './ai';
import { renderGame, renderMinimap } from './render';
import Hud from './Hud';
import { TICK_S } from './types';

const MINIMAP = 168;

/** 전적은 서버가 아니라 localStorage 에 둔다 — 시뮬레이션이 통째로 클라이언트에 있어서
 * 서버에 기록해봐야 얼마든지 위조할 수 있고, 그러면 트레이딩 잔고 같은 "진짜 서버 권위"
 * 기록 옆에 가짜 권위 기록이 하나 생길 뿐이다. */
const RECORD_KEY = 'ox64_s1_record';
function loadRecord(): { win: number; lose: number } {
  try {
    return { win: 0, lose: 0, ...(JSON.parse(localStorage.getItem(RECORD_KEY) ?? '{}') as object) };
  } catch {
    return { win: 0, lose: 0 };
  }
}

/** 게임 루프 중 예외가 나면 화면이 통째로 하얘져서 원인을 알 수 없다 — 최소한 무엇이
 * 터졌는지는 보여주고 다시 시작할 길을 준다(특히 폰에선 콘솔을 볼 방법이 마땅치 않다). */
class ErrorBoundary extends Component<{ children: ReactNode }, { err: Error | null }> {
  state: { err: Error | null } = { err: null };
  static getDerivedStateFromError(err: Error) {
    return { err };
  }
  componentDidCatch(err: Error) {
    console.error('[s1]', err);
  }
  render() {
    if (!this.state.err) return this.props.children;
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-bg px-6 text-center text-text">
        <p className="text-lg font-bold text-down">게임이 중단됐습니다</p>
        <p className="max-w-md break-words rounded-lg bg-panel px-3 py-2 font-mono text-[11px] text-muted">
          {this.state.err.message}
        </p>
        <button
          onClick={() => location.reload()}
          className="rounded-lg bg-accent px-5 py-2.5 text-sm font-bold text-black hover:brightness-110"
        >
          새로고침
        </button>
      </div>
    );
  }
}

export default function ScApp() {
  const [started, setStarted] = useState(false);
  const [record, setRecord] = useState(loadRecord);
  const [seed, setSeed] = useState(0); // 재시작할 때마다 Match 를 새로 마운트

  const [practice, setPractice] = useState(false);
  const save = (result: 'won' | 'lost' | null) => {
    if (!result || practice) return;
    const next = loadRecord();
    if (result === 'won') next.win++;
    else next.lose++;
    try {
      localStorage.setItem(RECORD_KEY, JSON.stringify(next));
    } catch { /* 비공개 브라우징에서도 전투는 계속할 수 있다. */ }
    setRecord(next);
  };
  if (!started) return <Menu record={record} practice={practice} setPractice={setPractice} onStart={() => setStarted(true)} />;
  return (
    <ErrorBoundary>
      <Match
        key={seed} practice={practice}
        onExit={result => { save(result); setStarted(false); }}
        onRestart={result => { save(result); setSeed(s => s + 1); }}
      />
    </ErrorBoundary>
  );
}

type GuideMode = 'touch' | 'keys' | 'tips';

function Guide({ mode }: { mode: GuideMode }) {
  const lines = mode === 'touch' ? [
    ['선택과 명령', '아군을 탭하거나 드래그해 선택하세요. 빈 땅은 이동, 적은 공격, 자원은 채집입니다.'],
    ['화면 이동', '두 손가락으로 지도를 밀거나 벌려 확대하세요. 손바닥 버튼을 켜면 한 손가락으로 움직일 수 있습니다.'],
    ['건설과 재개', '일꾼 → 건설 → 건물 → 위치 순으로 탭하세요. 공사장을 선택하면 재개하거나 취소할 수 있습니다.'],
    ['부대와 미니맵', '부대 번호를 길게 누르면 저장됩니다. 두 번 탭해 이동하세요. 공격을 누른 후 미니맵에 목표를 찍을 수 있습니다.'],
  ] : mode === 'keys' ? [
    ['선택 · 부대', 'Ctrl + 클릭 또는 더블 클릭으로 같은 종류 선택 · Shift로 추가/제외 · Ctrl + 0~9 저장 · Shift + 번호 추가 · 번호 두 번으로 이동'],
    ['이동 · 전투', 'M 이동 · S 정지 · A 공격 · P 순찰 · H 사수 · O 시즈 모드 · R 집결지 · Shift로 명령 예약 · 미니맵 우클릭으로 지시'],
    ['건설 · 생산', 'B 다음 S 디팟 / B 배럭 / R 리파이너리 / C 커맨드 센터 · V 다음 F 팩토리 · S 일꾼 / M 마린 / F 파이어뱃 / T 탱크'],
    ['화면 이동', '방향키 · 가장자리 · 휠 드래그 · 휠로 확대 · Shift + F2~F4 저장 후 F2~F4로 이동 · Space 알림 · Backspace 본진'],
    ['일꾼', 'G 채집 · C 반납 · R 수리 · 마침표로 쉬는 일꾼 찾기 · 미완성 건물을 우클릭하면 공사 재개'],
    ['취소 · 중단', 'Esc로 배치 취소 · 건설 중인 일꾼은 중단 · 공사장은 75% 환불 · 생산 대기열은 전액 환불 · F10 일시정지'],
  ] : [
    ['첫 건설', '드래그로 일꾼을 선택하고 디팟과 배럭을 지으세요. 여러 일꾼 중 가까운 한 명이 맡습니다.'],
    ['자원 확보', '커맨드 센터에서 일꾼을 생산하세요. 리파이너리를 지은 일꾼은 바로 가스를 캡니다.'],
    ['병력 생산', '배럭에서 마린을 모으고 리파이너리와 팩토리를 지어 파이어뱃과 탱크를 준비하세요.'],
    ['기지 파괴', '오른쪽 위에 적 기지가 있습니다. 공격 명령으로 진격해 적 건물을 모두 파괴하면 승리합니다.'],
  ];
  return <dl>{lines.map(([name, desc]) => <div key={name}><dt>{name}</dt><dd>{desc}</dd></div>)}</dl>;
}

function Menu({ record, onStart, practice, setPractice }: { practice: boolean; setPractice: (on: boolean) => void; record: { win: number; lose: number }; onStart: () => void }) {
  const [guide, setGuide] = useState<'touch' | 'keys' | 'tips'>(() =>
    matchMedia('(pointer:coarse)').matches ? 'touch' : 'keys'
  );
  return (
    <div className="arcade rts-menu" data-game="rts">
      <GameBar game="rts" />
      <main>
        <Cover game="rts">
          <div className="rts-level">
            <button aria-pressed={!practice} onClick={() => setPractice(false)}>일반</button>
            <button aria-pressed={practice} onClick={() => setPractice(true)}>연습</button>
          </div>
          <button className="arc-cta" onClick={onStart}><Play size={19} fill="currentColor" />게임 시작</button>
          {practice ? <div className="rts-record">느린 AI · 전적에 포함되지 않습니다</div> : <div className="rts-record"><Trophy size={17} />내 전적 <strong>{record.win}승</strong><i />{record.lose}패</div>}
        </Cover>
        <section className="rts-help">
          <div className="rts-guides" aria-label="플레이 가이드">
            {([
              ['touch', Smartphone, '터치 조작'],
              ['keys', Keyboard, 'PC 조작'],
              ['tips', Flag, '승리 전략'],
            ] as const).map(([id, Icon, label]) => (
              <button key={id} type="button" aria-pressed={guide === id} onClick={() => setGuide(id)}>
                <Icon size={18} />{label}
              </button>
            ))}
          </div>
          <Guide mode={guide} />
        </section>
      </main>
    </div>
  );
}

function Match({ onExit, onRestart, practice }: {
  onExit: (r: 'won' | 'lost' | null) => void;
  onRestart: (r: 'won' | 'lost') => void;
  practice: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const minimapRef = useRef<HTMLCanvasElement>(null);
  const controls = useRef<Controls | null>(null);
  if (!controls.current) controls.current = new Controls();
  const ctl = controls.current;
  const [loopErr, setLoopErr] = useState('');
  const [, refresh] = useReducer(n => n + 1, 0);

  useEffect(() => {
    const canvas = canvasRef.current!;
    const mm = minimapRef.current!;
    const ctx = canvas.getContext('2d');
    const mctx = mm.getContext('2d');
    if (!ctx || !mctx) {
      setLoopErr('화면을 초기화할 수 없습니다.');
      return;
    }
    const { g, view } = ctl;
    const ai = new AI(undefined, practice);
    const unbind = bindInput(ctl, canvas, mm);
    let raf = 0;
    let last = performance.now();
    let nextMap = 0, nextHud = 0;
    let frozen = false;

    const frame = (now: number) => {
      const dt = Math.max(0, Math.min(now - last, 200));
      last = now;
      const cw = canvas.clientWidth;
      const ch = canvas.clientHeight;
      if (!cw || !ch) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.round(cw * dpr), h = Math.round(ch * dpr);
      // 모바일 주소창 흔들림 때문에 매 프레임 백버퍼가 재할당되지 않게 8px 여유를 둔다.
      if (Math.abs(canvas.width - w) > 8 || Math.abs(canvas.height - h) > 8) {
        canvas.width = w;
        canvas.height = h;
        frozen = false;
      }
      view.resize(cw, ch, ctl.home);
      if (ctl.active) {
        g.update(dt * ctl.speed, () => ai.update(g, TICK_S));
        ctl.update(dt);
      }
      if (!frozen || ctl.active) {
        ctx.setTransform(canvas.width / view.vw, 0, 0, canvas.height / view.vh, 0, 0);
        renderGame(ctx, g, { camera: view.cam, vw: view.vw, vh: view.vh, dragBox: ctl.dragBox, ghost: ctl.ghost, ping: ctl.ping });
        if (now >= nextMap) {
          nextMap = now + 100;
          renderMinimap(mctx, g, view.cam, view.vw, view.vh, MINIMAP);
        }
      }
      // 시뮬레이션은 ref에서만 진행하고 HUD는 초당 8번 이하로 갱신한다.
      const shouldFreeze = !ctl.active;
      if ((ctl.active && now >= nextHud) || frozen !== shouldFreeze) {
        nextHud = now + 125;
        refresh();
      }
      frozen = shouldFreeze;
    };
    const loop = (now: number) => {
      try {
        frame(now);
        raf = requestAnimationFrame(loop);
      } catch (err) {
        console.error('[s1] loop', err);
        setLoopErr(err instanceof Error ? err.message : String(err));
      }
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      unbind();
    };
  }, [ctl, practice]);

  if (loopErr) throw new Error(loopErr);
  const { status } = ctl.g;
  const over = status !== 'playing';
  const pause = () => {
    ctl.paused = !ctl.paused;
    ctl.resetPointer();
    refresh();
  };
  return (
    <div className="arcade rts-match h-screen" data-game="rts" style={{ height: '100dvh' }}>
      <div className="rts-field">
        <canvas ref={canvasRef} aria-label="전장" style={{ cursor: ctl.hand ? 'grab' : ctl.prompt ? 'crosshair' : 'default' }} />
      </div>
      <Hud ctl={ctl} minimapRef={minimapRef} minimapSize={MINIMAP} onPause={pause} refresh={refresh} />
      {(over || ctl.paused) && (
        <div className="rts-overlay">
          <section role="dialog" aria-modal="true" aria-label="전투 메뉴">
            <h2>{over ? (status === 'won' ? '승리' : '패배') : '일시정지'}</h2>
            <p>{practice ? '연습' : '일반'} 대전 · {Math.floor(ctl.g.elapsed / 60)}분 {Math.floor(ctl.g.elapsed % 60)}초</p>
            {!over && <>
              <div className="rts-settings">
                {([['게임 속도', 'speed', [.65, 1, 1.5, 2]], ['화면 이동', 'edgeSpeed', [.5, 1, 1.5, 2]]] as const).map(([label, key, choices]) =>
                  <div key={key}><span>{label}</span>{choices.map(n =>
                    <button key={n} aria-pressed={ctl[key] === n} onClick={() => { ctl[key] = n; refresh(); }}>{n}×</button>
                  )}</div>)}
                <div><span>가장자리 이동</span>
                  <button aria-pressed={ctl.edge} onClick={() => { ctl.edge = !ctl.edge; refresh(); }}>{ctl.edge ? '켜짐' : '꺼짐'}</button>
                  {document.fullscreenEnabled && <button onClick={() => {
                    const op = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
                    void op.catch(() => ctl.notify('전체 화면을 사용할 수 없습니다', true));
                  }}>전체 화면</button>}
                </div>
              </div>
              <details><summary>조작법과 단축키</summary><Guide mode={matchMedia('(pointer:coarse)').matches ? 'touch' : 'keys'} /></details>
            </>}
            <div className="rts-continue">
              <button className="arc-cta" onClick={() => over ? onRestart(status) : pause()}>{over ? '다시 하기' : '계속하기'}</button>
              <button onClick={() => {
                if (over || window.confirm('진행 중인 전투를 끝내고 메뉴로 돌아갈까요?')) onExit(over ? status : null);
              }}>메뉴로</button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
