import { json } from '../../_shared';
import { type TfEnv, tfViewer } from '../../_tf';

/**
 * GET /tf/api/{state,trades,equity,events} — TradFi 봇 데이터. 허용 계정 확인 뒤 Worker ox64-tf(서비스 바인딩 TF)로 넘긴다(CLAUDE.md §11).
 * 주소 거르기·질의 값 자르기는 ox64-tf 와 PC 의 tweb 이 한다. 응답 코드: 401 로그인 · 403 허용 안 됨 · 502 PC/터널 끊김 · 503 엔진 꺼짐.
 */
export async function onRequestGet({ request, env }: { request: Request; env: TfEnv }): Promise<Response> {
  const noStore = { 'cache-control': 'no-store' };
  const v = await tfViewer(request, env);
  if (!v.ok) return json({ ok: false, error: v.status === 401 ? 'ox64 로그인 필요' : '볼 수 없는 계정' }, v.status, noStore);
  if (!env.TF) return json({ ok: false, error: '서비스 바인딩 TF 가 없습니다(wrangler.toml [[services]])' }, 500, noStore);
  const url = new URL(request.url);
  try {
    return await env.TF.fetch(`https://ox64-tf${url.pathname.replace(/^\/tf/, '')}${url.search}`);
  } catch {
    return json({ ok: false, error: 'PC 응답 없음' }, 502, noStore);
  }
}
