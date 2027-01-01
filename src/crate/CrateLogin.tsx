import { GameLogin } from '@/arcade/Arcade';
import { useCrateStore } from './useCrateStore';

export default function CrateLogin() {
  const login = useCrateStore((s) => s.login);
  const busy = useCrateStore((s) => s.busy);
  const error = useCrateStore((s) => s.error);
  return <GameLogin game="crate" login={login} error={error} busy={busy} />;
}
