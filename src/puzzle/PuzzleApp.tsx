import { useEffect } from 'react';
import { Cover, GameBar } from '@/arcade/Arcade';
import { Check, ChevronRight, Gem, Trophy } from 'lucide-react';
import './puzzle.css';
import PuzzleLogin from './PuzzleLogin';
import Board from './Board';
import Legend, { ShapeIcon } from './Legend';
import { usePuzzleStore } from './usePuzzleStore';
import type { PuzzleLevelInfo } from './api';

export default function PuzzleApp() {
  const init = usePuzzleStore((s) => s.init);
  const ready = usePuzzleStore((s) => s.ready);
  const authed = usePuzzleStore((s) => s.authed);

  useEffect(() => {
    init();
  }, [init]);

  if (!ready) {
    return (
      <div className="flex h-screen items-center justify-center bg-bg text-sm text-muted">
        <span className="animate-pulse">불러오는 중…</span>
      </div>
    );
  }
  if (!authed) return <PuzzleLogin />;
  return <PuzzleGame />;
}

function PuzzleGame() {
  const currency = usePuzzleStore((s) => s.currency);
  const bestLevel = usePuzzleStore((s) => s.bestLevel);
  const wins = usePuzzleStore((s) => s.gamesWon);
  const refillsLeft = usePuzzleStore((s) => s.refillsLeft);
  const activeGame = usePuzzleStore((s) => s.activeGame);
  const levels = usePuzzleStore((s) => s.levels);
  const busy = usePuzzleStore((s) => s.busy);
  const error = usePuzzleStore((s) => s.error);
  const toast = usePuzzleStore((s) => s.toast);
  const start = usePuzzleStore((s) => s.start);
  const openCell = usePuzzleStore((s) => s.open);
  const abandon = usePuzzleStore((s) => s.abandon);
  const refill = usePuzzleStore((s) => s.refill);
  const dismissToast = usePuzzleStore((s) => s.dismissToast);
  const backToLevels = usePuzzleStore((s) => s.backToLevels);
  const logout = usePuzzleStore((s) => s.logout);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(dismissToast, 1800);
    return () => clearTimeout(t);
  }, [toast, dismissToast]);

  const finished = activeGame && activeGame.status !== 'active';

  return (
    <div className="arcade arc-game puzzle" data-game="puzzle">
      <GameBar game="puzzle" logout={logout}>
        <span className="arc-balance" title="보유 재화"><Gem size={18} />{currency.toLocaleString()}</span>
      </GameBar>
      <main className="puzzle-main">
        {error && <p className="rounded-lg bg-downDim px-3 py-2 text-xs text-down">{error}</p>}

        {currency <= 0 && (
          <div className="flex items-center justify-between rounded-lg bg-downDim px-3.5 py-2.5 text-xs text-down">
            <span>재화가 바닥났습니다.</span>
            <button
              onClick={() => refill()}
              disabled={busy || refillsLeft <= 0}
              className="rounded-md bg-down/20 px-3 py-1.5 font-bold hover:brightness-110 disabled:opacity-40"
            >
              리필 ({refillsLeft}/일 남음)
            </button>
          </div>
        )}

        {!activeGame && (
          <>
            <Cover game="puzzle" />
            <div className="arc-section">
              <h2>레벨 선택</h2>
              <span><Trophy size={15} />최고 레벨 {bestLevel} · 클리어 {wins}회</span>
            </div>
            <LevelSelect levels={levels} currency={currency} best={bestLevel} busy={busy} onStart={start} />
          </>
        )}

        {activeGame && (
          <div className="puzzle-play">
            <div className="puzzle-intro">
              <h1>레벨 {activeGame.level}</h1>
              <div>보석 <strong>{activeGame.gemsFound} / {activeGame.gemsTotal}</strong><span>사용한 재화 {activeGame.spent}</span></div>
            </div>
            <div className="puzzle-hints">
              <h2>찾을 보석</h2>
              <Legend items={activeGame.legend} />
              <p>한 칸을 열 때마다 재화 {levels.find(l => l.level === activeGame.level)?.costPerOpen ?? 1}개가 필요해요. 색이 이어지는 방향을 따라가세요.</p>
            </div>
            <Board game={activeGame} onOpen={openCell} disabled={busy || activeGame.status !== 'active'} />
            <div className="puzzle-controls">
              {activeGame.status === 'active' ? (
                <button onClick={() => { if (window.confirm('이번 판을 포기하고 레벨 선택으로 돌아갈까요?')) void abandon(); }} disabled={busy} className="text-xs text-muted underline decoration-dotted underline-offset-2 hover:text-down">
                  포기하기
                </button>
              ) : (
                <span
                  className={
                    'text-xs font-bold ' +
                    (activeGame.status === 'won' ? 'text-up' : activeGame.status === 'lost' ? 'text-down' : 'text-muted')
                  }
                >
                  {activeGame.status === 'won' ? '클리어!' : activeGame.status === 'lost' ? '게임 오버' : '포기함'}
                </span>
              )}
              {finished && (
                <div className="flex gap-2">
                  <button
                    onClick={backToLevels}
                    className="rounded-md bg-panel2 px-3 py-1.5 text-xs font-bold text-text hover:brightness-110"
                  >
                    레벨 선택
                  </button>
                  <button
                    onClick={() => start(activeGame.level)}
                    disabled={busy || currency <= 0}
                    className="rounded-md bg-accent px-3 py-1.5 text-xs font-bold text-black hover:brightness-110 disabled:opacity-40"
                  >
                    다시 도전
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </main>

      {toast && (
        <div
          className={
            'pointer-events-none fixed left-1/2 top-6 z-50 -translate-x-1/2 rounded-full px-4 py-2 text-sm font-bold shadow-xl ' +
            (toast.kind === 'clear'
              ? 'bg-up text-black'
              : toast.kind === 'over'
                ? 'bg-down text-white'
                : 'bg-elevated text-text ring-1 ring-border')
          }
        >
          {toast.text}
        </div>
      )}
    </div>
  );
}

function LevelSelect({
  levels,
  currency,
  best,
  busy,
  onStart,
}: {
  levels: PuzzleLevelInfo[];
  currency: number;
  best: number;
  busy: boolean;
  onStart: (level: number) => void;
}) {
  return (
    <div className="puzzle-levels">
      {levels.map((l) => (
        <button
          key={l.level}
          onClick={() => onStart(l.level)}
          disabled={busy || currency <= 0}
          aria-label={`레벨 ${l.level} 시작`}
        >
          <span className="puzzle-lvl">레벨 {l.level}{best === l.level ? <Check size={19} /> : <ChevronRight size={18} />}</span>
          <span>{l.size}×{l.size} 보드 · 보석 {l.gemsTotal}개</span>
          <div className="puzzle-shapes">
            {l.types.map((t) => (
              <span key={t.typeKey} className="flex items-center gap-1" title={`${t.label} x${t.count}`}>
                <ShapeIcon shape={t.shape} color={t.color} cell={6} />
              </span>
            ))}
          </div>
          <span className="puzzle-reward"><Gem size={14} />클리어 +{l.reward}</span>
        </button>
      ))}
    </div>
  );
}
