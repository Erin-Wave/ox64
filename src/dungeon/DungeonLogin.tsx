import { GameLogin } from '@/arcade/Arcade';
import { useDungeonStore } from './useDungeonStore';

export default function DungeonLogin() {
  const login = useDungeonStore((s) => s.login);
  const busy = useDungeonStore((s) => s.busy);
  const error = useDungeonStore((s) => s.error);
  return <GameLogin game="dungeon" login={login} error={error} busy={busy} />;
}
