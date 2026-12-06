import { type TfEnv, TF_PAGE_HEADERS, tfDeniedPage, tfViewer } from '../_tf';

/**
 * GET /tf/ — TradFi 봇 현황 화면(public/tf/index.html)을 허용한 계정에게만 내준다(CLAUDE.md §11).
 * ⚠ 화면의 파일·데이터 주소는 전부 상대 경로(app.js, api/state)라 **끝의 / 가 있어야** /tf/ 아래로 풀린다 → /tf 는 /tf/ 로 보낸다.
 */
export async function onRequestGet({
  request,
  env,
  next,
}: {
  request: Request;
  env: TfEnv;
  next: () => Promise<Response>;
}): Promise<Response> {
  const url = new URL(request.url);
  if (!url.pathname.endsWith('/')) return Response.redirect(`${url.origin}/tf/${url.search}`, 308);
  const v = await tfViewer(request, env);
  if (!v.ok) return tfDeniedPage(v);
  const r = await next();
  const h = new Headers(r.headers);
  for (const [k, val] of Object.entries(TF_PAGE_HEADERS)) h.set(k, val);
  return new Response(r.body, { status: r.status, headers: h });
}
