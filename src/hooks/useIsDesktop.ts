import { useEffect, useState } from 'react';

const MOBILE = '(max-width: 767px), (pointer: coarse) and (max-height: 500px)';

/** 모바일은 md 미만 + 가로로 돌린 짧은 터치 화면. App.tsx의 그리드와 trading.css도 이 판정을 따른다.
 * 어긋나면 사이드바가 아직 안 생긴 좁은 화면에서 호가·체결을 세로로 쌓아 화면을 통째로 밀어내거나(OrderBook),
 * 좁은 화면에 가로로 긴 표를 그려 좌우 스크롤이 생긴다(PositionsPanel — 모바일은 카드). */
export function useIsDesktop(): boolean {
  const [is, setIs] = useState(() => !window.matchMedia(MOBILE).matches);
  useEffect(() => {
    const mq = window.matchMedia(MOBILE);
    const onChange = () => setIs(!mq.matches);
    onChange(); // 마운트 사이에 회전/리사이즈가 있었을 수 있다
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return is;
}
