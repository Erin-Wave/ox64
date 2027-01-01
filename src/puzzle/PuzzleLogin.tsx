import { GameLogin } from '@/arcade/Arcade';
import { usePuzzleStore } from './usePuzzleStore';

export default function PuzzleLogin() {
  const login = usePuzzleStore((s) => s.login);
  const busy = usePuzzleStore((s) => s.busy);
  const error = usePuzzleStore((s) => s.error);
  return <GameLogin game="puzzle" login={login} error={error} busy={busy} />;
}
