import { useRef, useState, type ReactNode } from 'react';
import {
  ArrowRight, ChartCandlestick, ChevronDown, Crosshair, Eye, EyeOff, Gem,
  LockKeyhole, LogOut, PackageOpen, Swords, UserRound, X,
} from 'lucide-react';
import Logo from '@/components/Logo';
import puzzle from './art/puzzle.webp';
import dungeon from './art/dungeon.webp';
import crate from './art/crate.webp';
import rts from './art/rts.webp';
import './arcade.css';

const games = {
  puzzle: { name: '보석찾기', path: '/b', icon: Gem, image: puzzle, type: '탐색 퍼즐', players: '1인',
    intro: '한 칸씩 열어 단서를 찾고, 숨은 보석의 모양을 완성하세요.' },
  dungeon: { name: '5분 던전', path: '/5m', icon: Swords, image: dungeon, type: '협동 카드 게임', players: '1~4인',
    intro: '파티원과 카드를 모아 5분 안에 마지막 보스를 쓰러뜨리세요.' },
  crate: { name: '상자깡', path: '/c', icon: PackageOpen, image: crate, type: '수집 · 합성', players: '1인',
    intro: '상자 속 재료를 모으고 같은 재료 두 개를 합쳐 더 비싸게 판매하세요.' },
  rts: { name: '미니 RTS', path: '/s1', icon: Crosshair, image: rts, type: '실시간 전략', players: 'AI 대전',
    intro: '미네랄과 가스를 모아 기지를 키우고 상대의 건물을 모두 파괴하세요.' },
};
export type GameKey = keyof typeof games;

export function GameBar({ game, logout, children }: {
  game: GameKey;
  logout?: () => Promise<void>;
  children?: ReactNode;
}) {
  const menu = useRef<HTMLDialogElement>(null);
  const current = games[game];
  const links = Object.values(games).map(({ path, name, icon: Icon }) => (
    <a key={path} href={path} aria-current={current.path === path ? 'page' : undefined}
      onClick={current.path === path ? (e) => { e.preventDefault(); menu.current?.close(); } : undefined}>
      <Icon size={18} />{name}
    </a>
  ));
  const trading = <a href="/" aria-label="트레이딩으로 돌아가기"><ChartCandlestick size={17} />트레이딩</a>;
  const exit = logout && <button type="button" onClick={() => { menu.current?.close(); void logout(); }} title="로그아웃">
    <LogOut size={17} /><span>로그아웃</span>
  </button>;

  return (
    <header className="arc-bar">
      <div className="arc-row">
        <a className="arc-brand" href="/" aria-label="ox64 홈"><Logo /></a>
        <nav aria-label="게임 목록">{links}</nav>
        <button className="arc-switch" type="button" aria-haspopup="dialog" aria-label={current.name + ' 게임 메뉴'}
          onClick={() => menu.current?.showModal()}><current.icon size={19} />{current.name}<ChevronDown size={16} /></button>
        <div className="arc-tools">{children}</div>
        <div className="arc-other">{trading}{exit}</div>
      </div>
      <dialog ref={menu} className="arc-menu" aria-label="게임 메뉴" onClick={(e) => {
        if (e.target === menu.current) menu.current.close();
      }}>
        <div>
          <div className="arc-menu-title">게임 메뉴<button type="button" aria-label="닫기" onClick={() => menu.current?.close()}><X /></button></div>
          <nav aria-label="다른 게임">{links}</nav>
          {trading}{exit}
        </div>
      </dialog>
    </header>
  );
}

export function Cover({ game, children }: { game: GameKey; children?: ReactNode }) {
  const info = games[game];
  return (
    <div className="arc-cover">
      <img className="arc-art" src={info.image} alt="" />
      <div className="arc-copy">
        <div className="arc-type"><info.icon size={18} />{info.type}<i />{info.players}</div>
        <h1>{info.name}</h1>
        <p>{info.intro}</p>
        {children}
      </div>
    </div>
  );
}

interface LoginProps {
  game: Exclude<GameKey, 'rts'>;
  login: (name: string, passcode: string) => Promise<void>;
  error: string | null;
  busy: boolean;
}

export function GameLogin({ game, login, busy, error }: LoginProps) {
  const [name, setName] = useState('');
  const [passcode, setPasscode] = useState('');
  const [visible, setVisible] = useState(false);
  const ready = !!name.trim() && passcode.length >= 4 && !busy;
  return (
    <div className="arcade arc-entry" data-game={game}>
      <GameBar game={game} />
      <main>
        <Cover game={game} />
        <form className="arc-login" onSubmit={(e) => {
          e.preventDefault();
          if (ready) void login(name.trim(), passcode).catch(() => {});
        }}>
          <h2>게임 입장</h2>
          <p>ox64 계정으로 플레이하세요.</p>
          <label htmlFor="arc-name">이름</label>
          <div className="arc-field">
            <UserRound size={19} />
            <input id="arc-name" name="username" value={name} onChange={(e) => setName(e.target.value)}
              autoComplete="username" autoCapitalize="none" maxLength={20} required placeholder="닉네임" />
          </div>
          <label htmlFor="arc-pass">패스코드</label>
          <div className="arc-field">
            <LockKeyhole size={18} />
            <input id="arc-pass" name="password" type={visible ? 'text' : 'password'} value={passcode}
              onChange={(e) => setPasscode(e.target.value)} autoComplete="current-password"
              minLength={4} maxLength={64} required placeholder="4자 이상" />
            <button type="button" onClick={() => setVisible(!visible)} aria-label={visible ? '패스코드 숨기기' : '패스코드 보기'}>
              {visible ? <EyeOff size={19} /> : <Eye size={19} />}
            </button>
          </div>
          {error && <p className="arc-error" role="alert">{error}</p>}
          <button type="submit" className="arc-cta" disabled={!ready}>{busy ? '입장 중…' : '입장하기'}<ArrowRight size={19} /></button>
          <p className="arc-footnote">처음 쓰는 이름으로 입장하면 계정이 만들어집니다.</p>
        </form>
      </main>
    </div>
  );
}
