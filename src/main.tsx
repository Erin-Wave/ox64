import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@/store/useSettingsStore'; // 모듈 로드 시 저장된 테마를 즉시 적용(FOUC 방지) — App import 보다 먼저
import './index.css';

// 코인 트레이딩과 무관한 퍼즐게임(/b)·5분 던전(/5m)·상자깡(/c)은 별도 진입점 — 라우터 없이
// pathname 으로만 분기해 트레이딩 쪽 번들(zustand 트레이딩 스토어 등)이 이 페이지들에 딸려오지 않게 한다.
const isPuzzle = location.pathname === '/b' || location.pathname.startsWith('/b/');
const isDungeon = location.pathname === '/5m' || location.pathname.startsWith('/5m/');
const isRts = location.pathname === '/s1' || location.pathname.startsWith('/s1/');
const isCrate = location.pathname === '/c' || location.pathname.startsWith('/c/');

async function render() {
  const root = createRoot(document.getElementById('root')!);
  if (isPuzzle) {
    document.title = 'ox64 · 보석찾기';
    const { default: PuzzleApp } = await import('./puzzle/PuzzleApp');
    root.render(
      <StrictMode>
        <PuzzleApp />
      </StrictMode>,
    );
  } else if (isDungeon) {
    document.title = 'ox64 · 5분 던전';
    const { default: DungeonApp } = await import('./dungeon/DungeonApp');
    root.render(
      <StrictMode>
        <DungeonApp />
      </StrictMode>,
    );
  } else if (isCrate) {
    document.title = 'ox64 · 상자깡';
    const { default: CrateApp } = await import('./crate/CrateApp');
    root.render(
      <StrictMode>
        <CrateApp />
      </StrictMode>,
    );
  } else if (isRts) {
    document.title = 'ox64 · 미니 RTS';
    const { default: ScApp } = await import('./sc/ScApp');
    // ⚠ StrictMode 를 쓰지 않는다 — 개발 모드에서 이펙트를 두 번 실행시키는데, 여기선 그게
    // 게임 루프(rAF)와 Game 인스턴스를 두 벌 만들어 시뮬레이션이 두 배 속도로 도는 것처럼 보인다.
    root.render(<ScApp />);
  } else {
    document.documentElement.classList.add('trading');
    const { default: App } = await import('./App');
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  }
}
render();
