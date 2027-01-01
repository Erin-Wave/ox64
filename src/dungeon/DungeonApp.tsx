import { useEffect } from 'react';
import { GameBar } from '@/arcade/Arcade';
import './dungeon.css';
import DungeonLogin from './DungeonLogin';
import Lobby from './Lobby';
import GameBoard from './GameBoard';
import { useDungeonStore } from './useDungeonStore';

export default function DungeonApp() {
  const init = useDungeonStore((s) => s.init);
  const ready = useDungeonStore((s) => s.ready);
  const authed = useDungeonStore((s) => s.authed);
  const startPolling = useDungeonStore((s) => s.startPolling);
  const stopPolling = useDungeonStore((s) => s.stopPolling);

  useEffect(() => {
    init();
  }, [init]);

  // 로그인된 동안 폴링 루프를 굴린다 — 방 생성/참가/시작/카드 플레이 전부 이 폴링으로 파티원과
  // 동기화된다(Durable Objects/WebSocket 대신 기존 OX 마켓메이커와 동일한 "D1 + 폴링" 패턴).
  // 간격은 고정이 아니라 방 상태에 따라 매 틱 다시 계산된다(useDungeonStore.delayFor).
  useEffect(() => {
    if (authed) startPolling();
    else stopPolling();
    return () => stopPolling();
  }, [authed, startPolling, stopPolling]);

  if (!ready) {
    return (
      <div className="flex h-screen items-center justify-center bg-bg text-sm text-muted">
        <span className="animate-pulse">불러오는 중…</span>
      </div>
    );
  }
  if (!authed) return <DungeonLogin />;
  return <DungeonGame />;
}

function DungeonGame() {
  const room = useDungeonStore((s) => s.room);
  const logout = useDungeonStore((s) => s.logout);

  // 로비(방 없음/대기)와 실제 플레이 화면을 방 상태로만 가른다 — 별도 화면 상태값을 두지 않는다.
  const inRun = room && room.status !== 'lobby';

  return (
    <div className="arcade arc-game dungeon" data-game="dungeon">
      <GameBar game="dungeon" logout={logout} />
      <main>{inRun ? <GameBoard /> : <Lobby />}</main>
    </div>
  );
}
