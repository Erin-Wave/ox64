/**
 * ox64.app/tf — TradFi 봇 현황(읽기 전용) 공용 조각. 구조는 CLAUDE.md §11.
 *
 * 브라우저 → /tf/(정적 화면, public/tf) → /tf/api/*(함수: ox64 세션 + 허용 계정) → 서비스 바인딩 TF(Worker ox64-tf)
 *   → Workers VPC → 터널 ox64-tf → 이 PC 127.0.0.1:8734(tweb, 읽기 전용) → 엔진
 *
 * ⚠ 실계정 자본·포지션이 보이는 화면이라 **허용한 ox64 계정만** 본다 — `TF_VIEWERS`(Pages 비밀값, 사용자 id 를 쉼표로)에 없으면
 *   화면도 데이터도 내주지 않는다(2026-12-06 사용자 지정: q·q1). 비밀값이 비어 있으면 아무도 못 본다(열어 두는 쪽으로 넘어지지 않게).
 * ⚠ D1 을 쓰지 않는다(세션은 HMAC 검증뿐) — 비용은 요청 수만(§6): 보는 동안 시간당 ~960건(상태 5초·거래 30초·자산 60초×2).
 */
import { type Env, getSession } from './_shared';

interface Fetcher {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}
export interface TfEnv extends Env {
  TF?: Fetcher;
  TF_VIEWERS?: string;
}

export type Viewer = { ok: true; name: string } | { ok: false; status: 401 | 403; name?: string };

export async function tfViewer(request: Request, env: TfEnv): Promise<Viewer> {
  const s = await getSession(request, env);
  if (!s) return { ok: false, status: 401 };
  const allow = (env.TF_VIEWERS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  return allow.includes(s.uid) ? { ok: true, name: s.name } : { ok: false, status: 403, name: s.name };
}

/** tweb 이 붙이던 보안 머리글과 같은 값(자기 파일만, 프레임 금지, 색인 금지). public/_headers 의 /tf/* 와 맞출 것. */
export const TF_PAGE_HEADERS: Record<string, string> = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'x-robots-tag': 'noindex, nofollow',
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; manifest-src 'self'; connect-src 'self'; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** 로그인 안 됨(401) / 허용 안 된 계정(403) 안내 — 화면 껍데기도 내주지 않는다. */
export function tfDeniedPage(v: Extract<Viewer, { ok: false }>): Response {
  const msg =
    v.status === 401
      ? '허용된 ox64 계정으로 로그인한 뒤 이 페이지를 다시 열어 주세요.'
      : `현재 계정(${esc(v.name ?? '')})에는 봇 현황을 볼 권한이 없습니다.`;
  const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="dark"><title>TradFi</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center;background:radial-gradient(ellipse at 50% -30%,#13363a,transparent 66%),#080e17;color:#f1f6fd;
font-family:system-ui,'Apple SD Gothic Neo','Malgun Gothic',sans-serif;word-break:keep-all}
main{width:min(420px,100% - 36px);background:#101b29;border:1px solid #27394c;border-radius:20px;overflow:hidden}
header{display:flex;align-items:center;gap:10px;font-size:22px;font-weight:800;border-bottom:1px solid #27394c;padding:21px 26px}
header svg{color:#59e3cb;width:28px;height:28px}header span{margin-left:auto;color:#a3b5ca;font-weight:500;font-size:13px}
section{padding:30px 26px}h1{font-size:23px;margin:0;letter-spacing:-.04em}p{font-size:15px;line-height:1.65;color:#b0c0d4;margin:12px 0 26px;overflow-wrap:anywhere}
a{display:flex;align-items:center;justify-content:center;padding:15px;border-radius:10px;background:#59e3cb;color:#071922;font-weight:700;text-decoration:none}a:hover{background:#98ffeb}
</style></head>
<body><main><header><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" aria-hidden="true"><path d="M3 16 10 9l4 4 7-8m-7 0h7v7M3 21h18"/></svg>TradFi<span>읽기 전용</span></header><section>
<h1>${v.status === 401 ? '봇 현황을 보려면 로그인하세요' : '접근 권한이 필요합니다'}</h1>
<p>${msg}</p><a href="/">${v.status === 401 ? 'ox64 로그인' : 'ox64로 돌아가기'}</a></section></main></body></html>`;
  return new Response(html, {
    status: v.status,
    headers: {
      ...TF_PAGE_HEADERS,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    },
  });
}
