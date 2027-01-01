import { useState } from 'react';
import { ArrowRight, ChartCandlestick, Eye, EyeOff, Info, LockKeyhole, Moon, Sun, UserRound } from 'lucide-react';
import { useSettingsStore } from '@/store/useSettingsStore';
import { useTradingStore } from '@/store/useTradingStore';
import Logo from './Logo';
import './Login.css';

/** 로그인과 가입은 같은 요청이다. 처음 쓰는 이름이면 새 계정이 된다. */
export default function Login() {
  const login = useTradingStore((s) => s.login);
  const busy = useTradingStore((s) => s.busy);
  const error = useTradingStore((s) => s.error);

  const [name, setName] = useState('');
  const [passcode, setPasscode] = useState('');
  const [visible, setVisible] = useState(false);
  const theme = useSettingsStore((s) => s.theme);
  const setTheme = useSettingsStore((s) => s.setTheme);
  const light = theme === 'light';

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || passcode.length < 4 || busy) return;
    login(name.trim(), passcode).catch(() => {});
  };

  return (
    <main className="login">
      <div className="login-art">
        <img src="/market-night.webp" alt="" draggable={false} />
        <Logo className="login-logo w-auto text-white" />
      </div>
      <button
        type="button"
        aria-label={light ? '다크 테마로 전환' : '라이트 테마로 전환'}
        className="login-theme"
        onClick={() => setTheme(light ? 'dark' : 'light')}
      >
        {light ? <Moon size={19} /> : <Sun size={20} />}
      </button>
      <div className="login-panel">
        <form onSubmit={submit}>
          <div className="login-kicker"><ChartCandlestick size={19} /> MOCK TRADING</div>
          <h1>모의 거래 시작하기</h1>
          <p className="login-intro">실시간 시세로 거래하고 친구들과 순위를 겨뤄보세요.</p>

          <label htmlFor="nickname">닉네임</label>
          <div className="login-field">
            <UserRound size={19} aria-hidden />
            <input
              id="nickname" name="username" autoComplete="username"
              value={name} onChange={(e) => setName(e.target.value)}
              required pattern=".*\S.*" maxLength={20} autoCapitalize="none" spellCheck={false}
              placeholder="닉네임을 입력하세요"
            />
          </div>
          <label htmlFor="passcode">패스코드</label>
          <div className="login-field">
            <LockKeyhole size={18} aria-hidden />
            <input
              id="passcode" name="password" autoComplete="current-password"
              value={passcode} onChange={(e) => setPasscode(e.target.value)}
              type={visible ? 'text' : 'password'} required minLength={4} maxLength={64}
              placeholder="4자 이상 입력하세요"
            />
            <button type="button" aria-label={visible ? '패스코드 숨기기' : '패스코드 보기'}
              onClick={() => setVisible((v) => !v)} className="grid h-full w-12 shrink-0 place-items-center hover:text-text">
              {visible ? <EyeOff size={19} /> : <Eye size={19} />}
            </button>
          </div>
          {error && <p role="alert" className="mt-3 rounded-lg bg-downDim px-3 py-2 text-sm text-down">{error}</p>}
          <button type="submit" disabled={busy} className="login-submit">
            {busy ? '입장 중…' : '입장하기'} <ArrowRight size={19} />
          </button>
          <p className="login-note"><Info size={15} /> 처음 쓰는 닉네임이면 자동으로 가입됩니다.</p>
        </form>
      </div>
    </main>
  );
}
