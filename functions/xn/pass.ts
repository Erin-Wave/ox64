import { type Env, getSession } from '../_shared';

/**
 * GET /xn/pass — XNova 입장표(CLAUDE.md §13). 게임 주소(https://xn.ox64.app)의 입구 화면이 ox64 세션 쿠키를 실어 부르면(같은 사이트라 SameSite=Lax 쿠키가 실린다)
 * 60초짜리 서명표를 준다. 답은 그 출처의 화면만 읽을 수 있다(CORS).
 * ⚠ 이 응답 말고는 어떤 API 에도 xn.ox64.app 을 허용하지 말 것 — 게임은 옛 PHP 화면이라 스크립트 구멍이 하나라도 있으면 그대로 뚫린다.
 * ⚠ 입장표 모양(`uid.만료초.HMAC-SHA256("enter|uid|만료초")`)은 Worker 쪽(`xnova-main/deploy/worker/src/index.ts`)과 같아야 한다.
 */
interface XnEnv extends Env {
  XN_GATE_SECRET?: string;
}
const GAME = 'https://xn.ox64.app';
const PASS_SECONDS = 60;

export async function onRequestGet({ request, env }: { request: Request; env: XnEnv }): Promise<Response> {
  if (request.headers.get('origin') !== GAME) return answer(403, { error: 'forbidden' });
  const s = await getSession(request, env);
  if (!s) return answer(401, { error: 'unauthorized' });
  if (!env.XN_GATE_SECRET) return answer(500, { error: 'XN_GATE_SECRET 이 없습니다.' });
  return answer(200, { t: await pass(s.uid, env.XN_GATE_SECRET) });
}

async function pass(uid: string, secret: string): Promise<string> {
  const until = Math.floor(Date.now() / 1000) + PASS_SECONDS;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`enter|${uid}|${until}`)));
  return `${uid}.${until}.${btoa(String.fromCharCode(...mac)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'access-control-allow-origin': GAME,
      'access-control-allow-credentials': 'true',
      vary: 'origin',
    },
  });
}
