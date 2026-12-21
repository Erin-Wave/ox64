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
      ? 'ox64 에 로그인해야 볼 수 있습니다. 로그인한 뒤 이 주소를 다시 열어 주세요.'
      : `지금 계정(${esc(v.name ?? '')})으로는 볼 수 없습니다.`;
  const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="dark"><title>TradFi</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0B0F14;color:#E6EDF3;
font-family:'Segoe UI','Malgun Gothic','Apple SD Gothic Neo',sans-serif}.c{max-width:360px;padding:28px 24px;margin:16px;
background:#151B23;border:1px solid #263040;border-radius:14px;text-align:center}h1{font-size:18px;margin:0 0 10px}
p{font-size:14px;line-height:1.6;color:#9AA7B4;margin:0 0 18px}a{display:inline-block;padding:9px 18px;border-radius:9px;
background:#2DD4BF;color:#0B0F14;font-weight:600;text-decoration:none}</style></head>
<body><div class="c"><h1>TradFi 봇 현황</h1><p>${msg}</p><a href="/">ox64 로 가기</a></div></body></html>`;
  return new Response(html, {
    status: v.status,
    headers: {
      ...TF_PAGE_HEADERS,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    },
  });
}
