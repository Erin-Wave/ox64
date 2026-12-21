// ox64.app/tf 화면 = PC 의 TradFi 읽기 전용 화면(tweb/static)의 복사본. 원본을 고쳤으면 `npm run sync:tf` → 커밋·푸시(CLAUDE.md §11).
//
// 원본은 사이트 맨 위(/)에서 도는 것을 전제로 절대 경로(/app.js, /api/state)를 쓴다. ox64 에선 /api/* 가 트레이딩 API 라
// 그대로 두면 엉뚱한 곳을 부른다 → 상대 경로로 바꿔 /tf/ 아래로 풀리게 하고, ox64 세션이 풀렸을 때(401·403)를 로그인 필요로 읽게 한다.
// 바꿀 자리를 못 찾거나 절대 경로가 남으면 멈춘다(원본 모양이 바뀐 것 — 이 스크립트의 바꾸기 규칙을 같이 고칠 것).
// 글꼴(fonts/*.woff — Proxima Nova 라틴 글자만, 2026-12-21)도 함께 복사한다. 화면 CSP 에 font-src 'self' 가 있어야 보인다(functions/_tf.ts · public/_headers).
// 앱 설치용 manifest.webmanifest·icons/*.png 도 복사한다 — manifest 의 start_url·scope·아이콘은 상대 경로여야 /tf/ 로 풀린다(id 만 "/tf/" 고정,
// ox64 앱 id "/" 와 달라야 홈 화면에 앱 두 개). CSP 에 manifest-src 'self' 필요.
//
// 쓰기: node scripts/sync-tf.mjs [원본 static 폴더]   (기본: D:/Project/harness/invest/1201/tweb/static, 또는 환경변수 TWEB_STATIC)
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = process.argv[2] || process.env.TWEB_STATIC || 'D:/Project/harness/invest/1201/tweb/static';
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'tf');
const MARK = '자동 복사본 — 원본은 PC 의 tweb/static. 여기를 고치지 말고 원본을 고친 뒤 npm run sync:tf';

/** [찾을 것, 바꿀 것, 최소 횟수] 를 차례로 — 하나라도 모자라면 실패 */
function rewrite(file, text, rules) {
  for (const [re, to, min] of rules) {
    const n = (text.match(re) || []).length;
    if (n < min) throw new Error(`${file}: ${re} 를 ${min}번 이상 찾아야 하는데 ${n}번 — 원본 모양이 바뀌었습니다`);
    text = text.replace(re, to);
  }
  return text;
}

mkdirSync(OUT, { recursive: true });

let html = readFileSync(join(SRC, 'index.html'), 'utf8');
html = rewrite('index.html', html, [[/(href|src)="\/(?!\/)/g, '$1="', 4]]);
html = html.replace(/<html([^>]*)>/, `<!-- ${MARK} -->\n<html$1>`);
if (/(href|src)="\/(?!\/)/.test(html)) throw new Error('index.html: 절대 경로가 남았습니다');
writeFileSync(join(OUT, 'index.html'), html);

let js = readFileSync(join(SRC, 'app.js'), 'utf8');
js = rewrite('app.js', js, [
  [/get\((['`])\/api\//g, 'get($1api/', 4],
  // 원본은 Access 로그인이 풀리면 HTML 이 오는 것으로 판단한다 — ox64 는 JSON 401(로그인)·403(허용 안 된 계정)으로 답한다
  [/if \(!ct\.includes\('json'\)\) throw/g, "if (r.status === 401 || r.status === 403 || !ct.includes('json')) throw", 1],
  [/'다시 로그인 필요 — 새로고침'/g, "'ox64 로그인 필요 — 새로고침'", 1],
]);
if (/['"`]\/api\//.test(js)) throw new Error('app.js: 절대 경로 /api/ 가 남았습니다');
writeFileSync(join(OUT, 'app.js'), `// ${MARK}\n${js}`);

for (const f of ['app.css', 'lwc.js', 'favicon.svg', 'LICENSE-lightweight-charts.txt']) copyFileSync(join(SRC, f), join(OUT, f));
mkdirSync(join(OUT, 'fonts'), { recursive: true });
const fonts = readdirSync(join(SRC, 'fonts')).filter((f) => f.endsWith('.woff'));
if (fonts.length < 3) throw new Error(`fonts: woff 가 ${fonts.length}개 — Regular·Semibold·Extrabold 가 있어야 합니다`);
for (const f of fonts) copyFileSync(join(SRC, 'fonts', f), join(OUT, 'fonts', f));
if (/url\(\s*['"]?\/(?!\/)/.test(readFileSync(join(OUT, 'app.css'), 'utf8'))) throw new Error('app.css: 절대 경로 url(/…) 가 있습니다');

const man = JSON.parse(readFileSync(join(SRC, 'manifest.webmanifest'), 'utf8'));
const abs = [man.start_url, man.scope, ...man.icons.map((i) => i.src)].filter((u) => typeof u !== 'string' || u.startsWith('/') || u.includes(':'));
if (abs.length || man.id !== '/tf/') throw new Error(`manifest: start_url·scope·icons 는 상대 경로, id 는 "/tf/" 여야 합니다 (${abs.join(', ') || man.id})`);
copyFileSync(join(SRC, 'manifest.webmanifest'), join(OUT, 'manifest.webmanifest'));
mkdirSync(join(OUT, 'icons'), { recursive: true });
for (const i of man.icons) copyFileSync(join(SRC, i.src), join(OUT, i.src));
const touch = html.match(/rel="apple-touch-icon" href="([^"]+)"/);
if (!touch || !html.includes('rel="manifest" href="manifest.webmanifest"')) throw new Error('index.html: manifest·apple-touch-icon 링크가 없습니다');
copyFileSync(join(SRC, touch[1]), join(OUT, touch[1]));

console.log(`public/tf ← ${SRC}`);
