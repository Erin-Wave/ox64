/**
 * ox64-tf — TradFi 봇 화면(이 PC 의 tweb, 127.0.0.1:8734)을 Workers VPC 로 읽어 Pages 함수에 넘겨준다(CLAUDE.md §11).
 *
 * - 공개 주소 없음: Pages 함수의 서비스 바인딩으로만 불린다. 로그인·허용 계정 확인은 그쪽(`functions/_tf.ts`)이 끝낸 뒤다.
 * - 보기 주소 넷(GET)만 통과 — tweb 이 이미 막지만(POST 405, 다른 주소 404) 여기서도 한 번 더 거른다. 질의 값의 범위는 tweb 이 자른다.
 * - 상태 코드: tweb 의 응답을 그대로(엔진이 꺼지면 503) · PC·터널이 끊겨 VPC 가 못 닿으면 502 — 화면이 둘을 다른 문구로 보여준다.
 */
interface Fetcher {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}
interface Env {
  TWEB: Fetcher;
}

const PATHS = new Set(['/api/state', '/api/trades', '/api/equity', '/api/events']);
const TIMEOUT_MS = 8000; // tweb 은 엔진에 4초까지 기다린다 — 그보다 길게
const NO_STORE = { 'cache-control': 'no-store' };

const json = (data: unknown, status: number) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...NO_STORE } });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== 'GET') return json({ ok: false, error: '읽기 전용' }, 405);
    const u = new URL(request.url);
    if (!PATHS.has(u.pathname)) return json({ ok: false, error: '없는 주소' }, 404);
    try {
      // 호스트 127.0.0.1 = tweb 의 Host 허용 목록(DNS rebinding 막기)에 이미 있는 값. 연결 대상은 VPC 서비스 설정이 정한다.
      const r = await env.TWEB.fetch(`http://127.0.0.1:8734${u.pathname}${u.search}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return new Response(r.body, {
        status: r.status,
        headers: { 'content-type': r.headers.get('content-type') ?? 'application/json; charset=utf-8', ...NO_STORE },
      });
    } catch (e) {
      return json({ ok: false, error: 'PC 응답 없음', detail: String((e as Error)?.name ?? e).slice(0, 80) }, 502);
    }
  },
};
