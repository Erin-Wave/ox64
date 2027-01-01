/**
 * GET /xn — XNova(우주 전략 게임)로 보내는 안내 화면(CLAUDE.md §13). 게임은 별도 출처이자 따로 설치하는 앱인 https://xn.ox64.app 에서 돈다.
 * 로그인 확인은 게임 쪽 입구 화면이 /xn/pass 로 한다.
 * ⚠ 여기서 게임을 열지 말 것(틀로든, ox64 앱 안에서의 자동 이동으로든) — /xn 은 ox64 앱의 범위(/) 안이고, 안드로이드는 앱 아이콘을 누르면 처음 화면이
 *   아니라 보던 화면을 다시 띄운다. 게임을 여기서 열었더니 ox64 아이콘을 눌러도 게임이 나왔다(2026-12-23 제보). 그래서 앱 안이면 설치 방법만 보여주고,
 *   사람이 떠나면 ox64 첫 화면으로 되돌려 놓는다. 새 창으로 여는 링크는 XNova 앱이 깔려 있을 때만 그 앱으로 넘어간다(없으면 ox64 앱 안에서 열린다).
 */
const GAME = 'https://xn.ox64.app';

const SCRIPT = `(function () {
  var open = document.getElementById('open'), copy = document.getElementById('copy');
  if (!matchMedia('(display-mode: standalone)').matches && navigator.standalone !== true) { location.replace(open.href); return; }
  document.getElementById('say').textContent = 'XNova는 ox64와 따로 설치하는 앱입니다. ' + ('standalone' in navigator
    ? '사파리에서 xn.ox64.app 을 열고 공유 단추를 누른 다음 "홈 화면에 추가"를 고르면'
    : '크롬에서 xn.ox64.app 을 열고 "설치"를 누르면') + ' 홈 화면에 XNova 아이콘이 생깁니다.';
  copy.hidden = false;
  copy.addEventListener('click', function () {
    navigator.clipboard.writeText('https://xn.ox64.app').then(function () { copy.textContent = '복사했습니다'; }, function () { copy.textContent = '복사하지 못했습니다'; });
  });
  open.textContent = '이미 설치했다면 XNova 열기';
  open.className = '';
  open.target = '_blank';
  document.addEventListener('visibilitychange', function () { if (document.hidden) { location.replace('/'); } });
})();`;

export function onRequestGet(): Response {
  const nonce = crypto.randomUUID();
  const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="#080f1b"><title>XNova</title><link rel="icon" href="${GAME}/favicon.ico">
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center;background:#030913;color:#eff6ff;font-family:system-ui,'Apple SD Gothic Neo','Malgun Gothic',sans-serif}
.c{width:min(100%,460px);word-break:keep-all;padding:0 24px 36px}
.c::before{content:"";display:block;height:clamp(165px,36svh,320px);margin:0 -24px -20px;background:linear-gradient(0deg,#030913,transparent 50%),url(${GAME}/css/horizon-v1.webp) 74% center/cover;border-radius:16px}
h1{position:relative;margin:0 0 18px}h1 img{width:190px;display:block}p{font-size:15px;line-height:1.7;color:#b6cbe2;margin:0 0 26px}
a,button{display:block;width:100%;margin-top:10px;padding:14px 10px;border-radius:10px;border:1px solid #324963;background:#101d2e;color:#ecf5ff;line-height:1.45;text-decoration:none;text-align:center;cursor:pointer;font-family:inherit;font-size:16px;font-weight:700}
.main{background:#67daff;border-color:#67daff;color:#031524}a:last-child{border-color:transparent;background:none;color:#9db7d6;font-size:14px}[hidden]{display:none}
</style></head><body><div class="c"><h1><img src="${GAME}/css/xnova-v1.svg" alt="XNova"></h1><p id="say">게임으로 넘어가고 있습니다.</p><button id="copy" class="main" type="button" hidden>주소 복사</button><a id="open" class="main" href="${GAME}/" rel="noopener">XNova 열기</a><a href="/">ox64로 가기</a></div>
<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex, nofollow',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src ${GAME}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    },
  });
}
