import { type Env, getSession } from '../_shared';

/**
 * GET /xn — XNova(우주 전략 게임) 입구(CLAUDE.md §13). 게임은 별도 출처 https://xn.ox64.app(Worker ox64-xn → 터널 → 이 PC 의 도커)에서 돌고,
 * 여기서는 ox64 로그인을 확인한 뒤 60초짜리 입장표를 붙인 전체 화면 틀만 내준다.
 * ⚠ 게임을 ox64.app 안에서 바로 내주지 말 것 — 옛 PHP 화면에 스크립트 구멍이 하나라도 있으면 같은 출처인 /api/order·/tf 를 부를 수 있다.
 * ⚠ 입장표 모양(`uid.만료초.HMAC-SHA256("enter|uid|만료초")`)은 Worker 쪽(`xnova-main/deploy/worker/src/index.ts`)과 같아야 한다.
 */
interface XnEnv extends Env {
  XN_GATE_SECRET?: string;
}
const GAME = 'https://xn.ox64.app';
const PASS_SECONDS = 60;

export async function onRequestGet({ request, env }: { request: Request; env: XnEnv }): Promise<Response> {
  const s = await getSession(request, env);
  if (!s) return page(401, card('ox64 에 로그인해야 할 수 있는 게임입니다. 로그인한 뒤 이 주소를 다시 열어 주세요.'));
  if (!env.XN_GATE_SECRET) return page(500, card('서버 설정이 빠져 있습니다(XN_GATE_SECRET).'));
  // 틀 안 화면이 바깥 주소를 멋대로 바꾸지 못하게 sandbox 로 묶는다(사람이 누른 이동·새 창은 된다)
  return page(
    200,
    `<iframe src="${GAME}/_enter?t=${await pass(s.uid, env.XN_GATE_SECRET)}" title="XNova" sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation"></iframe>`,
  );
}

async function pass(uid: string, secret: string): Promise<string> {
  const until = Math.floor(Date.now() / 1000) + PASS_SECONDS;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`enter|${uid}|${until}`)));
  return `${uid}.${until}.${btoa(String.fromCharCode(...mac)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

const card = (msg: string) => `<div class="c"><h1>XNova</h1><p>${msg}</p><a href="/">ox64 로 가기</a></div>`;

function page(status: number, body: string): Response {
  const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="#0F1730"><title>XNova</title><link rel="icon" href="${GAME}/favicon.ico">
<style>html,body{margin:0;height:100%;background:#0F1730;color:#E6EBFB;font-family:'Segoe UI','Malgun Gothic','Apple SD Gothic Neo',sans-serif}
body{display:flex;align-items:center;justify-content:center}iframe{position:fixed;inset:0;width:100%;height:100%;border:0}
.c{max-width:360px;padding:28px 24px;margin:16px;background:#1B2745;border:1px solid #33497D;border-radius:14px;text-align:center}
h1{font-size:18px;margin:0 0 10px}p{font-size:14px;line-height:1.6;color:#A9B6D3;margin:0 0 18px}a{display:inline-block;padding:9px 18px;
border-radius:9px;background:#59C9E0;color:#04131A;font-weight:600;text-decoration:none}</style></head><body>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex, nofollow',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; frame-src ${GAME}; img-src ${GAME}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    },
  });
}
