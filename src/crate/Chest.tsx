import { useId } from 'react';

const finishes = ['#db9256', '#5ed6a3', '#58b6ff', '#be8aff', '#ffbe49'];

/** 보유 상자와 상점에서 같은 단계는 같은 색과 잠금장식으로 표시한다. */
export default function Chest({ level }: { level: number }) {
  const id = useId();
  const color = finishes[level - 1] ?? finishes[0];
  return (
    <svg viewBox="0 0 90 74" className="chest" aria-hidden="true" fill="none">
      <defs>
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop stopColor="#fff6d6" />
          <stop offset=".21" stopColor={color} />
          <stop offset="1" stopColor={color} stopOpacity=".45" />
        </linearGradient>
      </defs>
      <ellipse cx="45" cy="65" rx="36" ry="5" fill="#08060e" opacity=".42" />
      <path d="M8 31Q8 10 27 10H63Q82 10 82 31L79 59Q79 65 73 65H17Q11 65 11 59Z" fill="#3d2630" stroke="#211d2a" strokeWidth="3"/>
      <path d="M10 30Q10 11 27 11H63Q80 11 80 30ZM13 39H77L75 59H15Z" fill={color} opacity=".56"/>
      <path d="M12 22H78M14 48H76" stroke="#291825" strokeWidth="2" opacity=".6"/>
      <path d="M8 30Q8 9 27 9H63Q82 9 82 30H73Q73 15 60 15H30Q17 15 17 30ZM9 38H17L19 57H71L73 38H81L79 63H11ZM5 29H85V36H5Z" fill={`url(#${id})`} stroke="#311f29" strokeWidth="1.7" strokeLinejoin="round" />
      <path d="M26 10Q20 16 20 30L22 61M64 10Q70 16 70 30L68 61" stroke="#2a1824" strokeWidth="9" />
      <path d="M26 10Q20 16 20 30L22 61M64 10Q70 16 70 30L68 61" stroke={color} strokeWidth="6"/>
      <path d="M8 31H82" stroke="#fff6c2" strokeWidth="2" />
      <path d="m45 21 13 10-4 14-9 6-9-6-4-14Z" fill="#ffcd76" stroke="#422231" strokeWidth="2" />
      <path d="m45 26 8 7-8 12-8-12Z" fill={color} stroke="#542534" strokeWidth="2"/>
      <path d="m45 27 7 6-7 1-6-1Z" fill="white" opacity=".75" />
      {level >= 3 && <path d="m74 0 2 7 7 2-7 2-2 7-2-7-7-2 7-2Z" fill="#fff9da" />}
      {level >= 5 && <path d="M18 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2Z" fill="#fff9da"/>}
    </svg>
  );
}
