# ox64 — Mock Trading Platform

> 지인들끼리 수익률을 겨루는 모의 선물 트레이딩 플랫폼. 실시간 시세(바이낸스) 기반 롱/숏 진입·청산 연습 + **친구 랭킹**.
> **서버 권위 구조**: 잔고·포지션·주문·손익은 전부 서버(Cloudflare D1)가 계산·보관하고, 체결가는 서버가 외부
> 거래소(OKX→Coinbase 폴백, 원화 마켓은 빗썸, §3·§4)에서 직접 받아 쓴다 → 클라이언트가 가격/잔고를 조작해도 무의미.
> **지갑이 둘**이다 — USDT 지갑(`users.balance`)과 원화 지갑(`users.krw_balance`, 빗썸 원화 마켓 전용). §4 "원화 마켓".
> 프론트(정적 SPA) + 백엔드(Cloudflare Pages Functions) 를 **한 레포·한 배포**로 운영.

> **이 문서 읽는 법** — §1~§3 = 구조 · §4 = 체결·정산 규칙(돈이 걸린 부분) · §5 = 배포·마이그레이션 ·
> **§6 = D1 예산과 함정(새 기능을 얹기 전에 반드시 볼 것)** · §7~§10 = 트레이딩과 분리된 독립 게임 셋 · §11 = TradFi 봇 현황(/tf, 운영자 전용) · §12 = 백로그 · §13 = XNova(/xn).
> **⚠ 표시는 "여기서 실제로 사고가 났다"는 뜻**이다 — 그 규칙을 되돌리기 전에 문단을 끝까지 읽을 것.
> 완료된 작업의 이력·실측치는 [docs/HISTORY.md](docs/HISTORY.md) 에 있다(§12). `AGENTS.md` 는 이 파일을 가리키는
> 포인터이므로 내용은 **여기에만** 쓴다.

## 1. 기술 스택 (선정 이유 = 성능 + 무결성)

| 역할 | 기술 | 이유 |
| --- | --- | --- |
| 프레임워크 | **Vite + React (TS)** | 순수 SPA, Pages 배포 최적화 |
| 차트 | **TradingView Lightweight Charts v4** | Canvas 초경량, 실시간 60fps |
| 실시간 시세 | **RxJS + Native WebSocket** | 초당 수십 틱 스트림(표시 전용) |
| 상태/UI | **Zustand + Tailwind CSS** | selector 구독으로 리렌더 차단 |
| **백엔드** | **Cloudflare Pages Functions** (`functions/`) | 프론트와 같은 레포·배포. `/api/*` 라우트 |
| **DB** | **Cloudflare D1 (SQLite)** | 서버 권위 저장소 |
| **인증** | HMAC 서명 세션 쿠키 + PBKDF2 패스코드 | 세션테이블 불필요. 쿠키 30일. 클라 `init/refresh` 는 **401 일 때만** 로그아웃(일시적 네트워크/5xx 엔 세션 유지, `api.ts ApiError`) |

> **왜 서버 권위인가**: 클라 값은 콘솔로 100% 변조 가능 → 랭킹이 무의미. 진실원본을 서버로 옮김.

## 2. 폴더 구조 (역할 한 줄)

```
ox64/
├── index.html              SPA 진입(다크). favicon + Proxima Nova + 구글 애드센스 로더(ca-pub-6831535776648677, 광고 단위 없음)
├── wrangler.toml           Pages+Functions 설정. D1 바인딩(DB) 코드 관리 → Git 배포가 읽음 · **Smart Placement**(`[placement] mode="smart"`, 2026-11-20 — 함수를 D1 primary(서울 ICN) 가까이에서 돌려 DB 왕복을 줄인다. 확인 = 함수 응답 `cf-placement` 헤더)
├── schema.sql              D1 스키마(users/positions/orders/pending_orders/conditional_orders/spot_orders(폐기)/spot_trades/spot_candles/spot_candle_packs/spot_bot_state/usage_meter/puzzle_*/dungeon_*/crate_stats). wrangler d1 execute 로 적용
├── docs/HISTORY.md         완료된 작업의 배경·수정·검증 기록(규칙의 진실원본은 이 문서 본문)
├── scripts/                d1-budget.mjs(D1 예산 점검, §6) · sim-crate.ts(`npm run sim:crate` — 드롭 확률·가격·가치를 바꿨으면 반드시, §10) · sim-bot.ts(`npm run sim:bot` — 봇 심리·관심도 파라미터를 바꿨으면 반드시. 기본 1초 틱 7일=한 주. "시장처럼 보이는가"(봉 폭·관심도·테이프)를 1초·5초 틱 **둘 다**) · **sim-edge.ts(`npm run sim:edge` — 가격 모델을 바꿨으면 반드시. 차트 신호(모멘텀·이평 괴리·돌파·낙폭)와 봇 내부 상태로 미래 수익률을 맞혀 보는 엣지 점검. 합격 = 전부 0 과 구별 안 됨, §4 가상 코인)** · **sim-impact.ts(`npm run sim:impact` — 유저 체결이 가격을 옮기는 폭·봇 스프레드·호가 물량을 바꿨으면 반드시. 혼자서 가격을 밀어 이익을 남기는 수법을 되풀이해 하나라도 이익이면 실패, 약 5초)** · check-walls.ts(`npm run check:walls` — 봇 체결·기준가·호가가 유저 지정가를 관통하는지 7개 상황 × 2만 틱, 벽·체결 미세구조를 바꿨으면 반드시. 위반 0 이 합격) · check-candles.ts(`npm run check:candles` — 가상 코인 1분봉 묶음의 부호화 왕복·넘기기·네 출처 합치기를 느린 교과서 식과 대조, 캔들 저장 형식·넘기는 시점·합치는 규칙을 바꿨으면 반드시. 불일치 0 이 합격) · sync-tf.mjs(`npm run sync:tf` — PC 의 TradFi 화면(tweb/static)을 public/tf 로 복사하며 절대 경로를 상대 경로로, §11)
├── vite.config.ts          @ alias(src), charts/rx 청크 분리
├── tailwind.config.js       색상 토큰이 CSS 변수 참조 — 실제 값은 src/index.css 테마 블록
├── cron/                   ── 접속자 없이도 돌아야 하는 백그라운드 전용 Cron Worker(메인 Pages 와 별도 배포) ──
│   ├── wrangler.toml       name="ox64-liquidation-cron", 같은 D1 바인딩, crons=["* * * * *"]
│   └── index.ts            매 1분 "전 페어 봇 버스트(runMarketMakerBursts) → sweepTriggers **1회**" — ⚠⚠ **이 일은 cron 이 아니라 Durable Object `MarketClock` 안에서 돈다**(cron 은 깨우기만, CPU ~1ms). ⚠ **DO 요청이 둘**이다(2026-11-20): `/burst`(봇) → `/sweep`(트리거 평가, 버스트가 넘긴 가격 범위·기준가를 본문으로) — 요청마다 CPU·D1 호출 한도를 따로 받고(실측) 봇이 죽어도 sweep 은 돈다. 잠금(409)도 종류별. scheduled invocation 은 무료 CPU 10ms 가 **엄격**해서(2026-10-01 연속 exceededCpu → EW 1분봉 10~30분 공백 + sweep 증발) 최적화 후에도 10~14ms 로 넘쳤고, DO 요청은 CPU 를 따로·요청당 30초 받는다(§6). DO 저장소는 안 쓴다(D1 만). 읽기는 batch 로 묶고(D1 호출 1회 ≈ CPU 0.45ms), 버스트 중간 틱은 사다리를 안 만든다. 손댔으면 `npx wrangler tail ox64-liquidation-cron --format json` 의 scheduled·durableObject 이벤트 `cpuTime` 을 볼 것. ⚠ 4라운드 반복은 invocation당 쿼리 한도(50)를 넘겼다 → 버스트의 **기준가 경로**(rangeOfPath) 최저/최고로 한 번에 판정. fetch() 는 CRON_SECRET 수동 트리거
├── tf/                     ── ox64.app/tf(TradFi 봇 현황, §11)의 데이터 통로 — 별도 Worker(수동 배포) + PC 쪽 터널 ──
│   ├── wrangler.toml       name="ox64-tf", 공개 주소 없음(workers_dev·preview 꺼짐), VPC 바인딩 TWEB → 서비스 `ox64-tweb`(터널 `ox64-tf` 너머 127.0.0.1:8734)
│   ├── index.ts            GET 보기 주소 넷만 VPC 로 전달(502 = PC·터널 끊김, tweb 의 503 = 엔진 꺼짐은 그대로). Pages 함수의 서비스 바인딩으로만 불린다
│   └── tunnel.py           PC 에서 cloudflared 를 창 없이 띄우고 죽으면 다시 띄움(HKCU Run `ox64TfTunnel`, 뮤텍스로 1개만)
├── functions/              ── 백엔드 (Cloudflare Pages Functions, /api/*) ──
│   ├── _middleware.ts      Host 가 ox64.app/localhost 가 아니면(*.pages.dev 포함) ox64.app 으로 301
│   ├── _shared.ts          인증(HMAC/PBKDF2)·서버측 시세·D1 타입·loadState + **돈 쓰기 헬퍼**(`guardStmt`/`guardedBatch`/`claimThenSettle`·`positionAddStmts`·`positionClaimStmt`·`pendingClaimStmt`, §4 돈 쓰기 규칙) + **실제 코인 호가창**(`fetchBook`/`walkBook` — 시장가 물량 한도, §4) + 거래 심볼 화이트리스트(`USDT_SYMBOLS` = src/symbols.ts SYMBOLS)
│   ├── _budget.ts          **D1 쓰기 예산 계량기 + 서킷 브레이커**(§6) — 스스로 반복 도는 경로(봇 틱·repeating 조건부·큰 지정가 재체결)만 `usage_meter` 에 누적, 선을 넘으면 그 경로만 물러남. 계량 문장은 **이미 도는 batch 에 얹고**, 조회는 **오늘 한 행만**(PK)
│   ├── _coins.ts           **가상 코인 목록·상장·상폐**(§4 가상 코인) — 코인 하나 = D1 `spot_bot_state` 한 행(`list_at`/`list_price`/`delist_at`/`settle_price`). 단계 판정(`phaseOf`)·isolate 캐시(30초, 낡으면 이미 도는 batch 에 얹어 새로 읽는다)·커밋 순간 열려 있는지 보는 가드(`coinOpenGuardStmt`)·정산가 확정(`freezeCoins`)·기록 정리(`cleanupDelisted`, cron)·운영자 판정(`isCoinAdmin`)
│   ├── _trading.ts         runTriggers = 강제청산→상폐 정산→지정가→SL/TP→조건부 평가 본체 / checkTriggers(env,uid) = 접속 폴링 1인분 / sweepTriggers(env) = cron 전 유저(**같은 본체 공유** — "접속 중에만 되는 기능"이 갈라지지 않게). 체결은 요청당 몫(`FillBudget`) 안에서만
│   ├── _crateData.ts       상자깡(§10) 콘텐츠 + 순수 로직(D1 없음). **밸런스 진실원본, 고쳤으면 `npm run sim:crate`**
│   ├── _dungeonData.ts     5분 던전(§8) 콘텐츠 — 아이콘 5/영웅 6/몬스터 24/함정 6/포션 4/보스 4/던전 4, partyScale
│   ├── _dungeonEngine.ts   5분 던전 순수 게임 로직(D1 없음) — 셔플/덱빌드/드로우/요구치/함정/adaptReq
│   ├── _tf.ts              TradFi 봇 현황(§11) — 허용 계정 판정(`tfViewer`: 세션 uid ∈ 비밀값 `TF_VIEWERS`, D1 없음)·거절 화면·보안 머리글
│   ├── tf/                 index.ts = GET /tf/(허용 계정만 public/tf/index.html, /tf → /tf/ 308) · api/[[path]].ts = GET /tf/api/* → 서비스 바인딩 TF
│   ├── xn/                 XNova(§13): index.ts = GET /xn 안내 화면(브라우저면 https://xn.ox64.app 으로 보내고 ox64 앱 안이면 설치 방법만) · pass.ts = GET /xn/pass 입장표(세션 확인, xn.ox64.app 에만 CORS, D1 0)
│   └── api/
│       ├── login.ts        POST (없는 이름=가입, 있으면 패스코드 검증 → 쿠키 30일) · logout.ts POST
│       ├── state.ts        GET (checkTriggers 후 계정 상태). **`?tick=<pair>` 통합 폴링** — 호가·체결·캔들(+`&state=1` 계정)을 한 요청으로(§6), **DB 왕복 2번**(읽기 전부를 봇 상태 행과 한 batch — `runMarketMakerWith(env, pair, [...latestCandlePlan.stmts, ...accountReads.stmts])` + 봇 커밋, §6 "지연의 주인"). ⚠ 이 파일이 `api/spot.ts` 를 import 하는 방향이어야 한다(반대면 순환)
│       ├── order.ts        POST (open/close/limitClose/limitOpen/**limitRange**(분할 지정가)/cancelLimit/**cancelAllLimits**(미체결 전부 취소 — 환불은 지워지는 행에서 지갑별로, 문장 2개)/editLimit/setSlTp/conditionalOpen/cancelConditional). **원웨이 넷팅**(§4) — 실제 코인 시장가는 `_shared.planRealEntry`, 지정가 배치는 `placeLimitLegs`. 응답은 `loadState(…, body.ordersSince)` 로 **주문내역 증분**(§6) — 응답용 읽기는 쓰기 batch **끝에** 얹어 받는다(`stateReadStmts` → `parseStateRows` → `loadState(…, snapshot, head)` 는 안 읽는다, §6 "지연의 주인") + 시장가를 다 못 채웠으면 `notice`(호가 물량·증거금 한도 안내, 에러 아님)
│       ├── refill.ts       POST (파산 안전망 — 1일 3회, +10,000 USDT, 판정은 두 지갑 합산)
│       ├── coins.ts        GET/POST — 코인 관리(상장·예약 취소·상폐·상폐 취소, **운영자 계정만** — §4 가상 코인)
│       ├── convert.ts      POST USDT↔원화 지갑 환전(수수료 0, 환율=서버가 받은 빗썸 USDT/KRW, 한도 min(잔고, 잔고+그 지갑 uPnL), 기록=orders kind='convert')
│       ├── spot.ts         GET (OX 호가창·체결 표시용, ?candles=1) + runMarketMaker() — 봇 심리 모델(nextMarketState)이 기준가를 옮기고 사다리를 깐다. **틱은 순수 계산(simulateTick), N틱 메모리 → 커밋 1회 = 1행**(runBotTicks) — 사다리(`book_json`)·테이프(`tape_json`)·진행 중 캔들(`live_json`)·닫힌 1분봉 대기 묶음(`pack_json`)이 그 한 행. 봇 호가는 에스크로 없음, 체결 뒤 정산은 `botFillStmts`
│       ├── leaderboard.ts  GET (자산=잔고+미실현PnL 순위)
│       ├── puzzle.ts       GET/POST — 퍼즐게임(§7). 별도 재화, 보드 정답은 서버만
│       ├── crate.ts        GET/POST — 상자깡(§10). ⚠ **한 요청 = 읽기 1행 + 쓰기 1행**(유저 상태 전부가 한 행의 JSON) — 아이템을 행으로 쪼개지 말 것
│       └── dungeon.ts      GET/POST — 5분 던전(§8). GET 폴링이 곧 동기화 — ⚠ **GET 은 D1 왕복 2회·쓰기 0회** 유지
├── public/
│   ├── favicon.png · icons/ · manifest.webmanifest · fonts/  탭·앱 아이콘(어두운 바탕 — §6 favicon·앱 아이콘 항목) · 앱 설치 정보(id "/") · ProximaNova ttf 4종
│   ├── _redirects          `/* /index.html 200` — SPA 폴백(/api/* 는 Functions 가 먼저). /b,/5m,/s1,/c 직접 진입용
│   ├── _routes.json        ⚠ Functions 를 타는 경로 = `/api/*` + 문서 경로(/, /b, /5m, /s1, /c — *.pages.dev 리다이렉트용) + `/tf`·`/tf/`·`/tf/api/*`(§11 — `/tf/*` 로 넓히면 JS·CSS 까지 함수를 탄다) + `/xn`·`/xn/`·`/xn/pass`(§13)뿐. 없으면 루트 `_middleware` 때문에 JS·폰트·이미지까지 전부 함수 요청으로 집계됐다(페이지 한 번에 ~15~20건, 무료 10만/일). **새 SPA 경로를 만들면 여기에도**
│   ├── _headers            `/tf/*` 보안 머리글(CSP 자기 파일만·프레임 금지·noindex) — 화면 문서는 함수가 같은 값을 붙인다(`_tf.ts TF_PAGE_HEADERS`)
│   ├── tf/                 TradFi 화면 **자동 복사본**(`npm run sync:tf`, 직접 고치지 말 것) — index.html·app.js·app.css·lwc.js(LWC v5 단독 번들)·favicon.svg·fonts/(Proxima Nova woff 3개)·manifest.webmanifest·icons/(TradFi 앱, id "/tf/")
│   └── ads.txt             애드센스 판매자 선언(없으면 경고). 정적 파일이 `_redirects` 보다 먼저 매칭
└── src/                    ── 프론트 ──
    ├── App.tsx             세션확인 → Login 또는 트레이딩 UI(반응형) + 랭킹/설정 모달. PC 2열 그리드의 차트↔포지션 행 높이는 분할선(`hooks/usePanelSplit.ts` — 드래그·더블클릭 원복·↑/↓, localStorage). ⚠ 드래그 중엔 리렌더 없이 그리드 style 만 직접 바꾼다(App 이 다시 그려지면 전 패널이 렌더된다). 분할선은 포지션 패널 **밖**의 별도 그리드 칸(안에 두면 패널 스크롤에 같이 밀린다). **모바일 차트 높이 = 45vh + 아래 패널 지표 1개당 8vh(최대 3개분)** — CSS 변수 `--chart-vh`, 가로로 돌린 폰에서는 화면에 맞춰 최소 높이를 확보하고 PC는 그리드가 높이를 결정한다(고정 45vh 면 오실레이터 두세 개에 캔들이 한 줄로 눌렸다). **모바일 롱/숏 = 화면 맨 아래 거래 바**(2026-12-07 — 버튼이 세로 스택 중간의 주문 폼 끝에 있어 차트를 보다 주문하려면 매번 위아래로 스크롤했다): App 이 스크롤 영역 **밖** 맨 아래에 자리(`tradeBarSlot`, PC는 `hidden`)만 두고 내용은 OrderPanel 이 포털로 그린다(아래). ⚠ 루트 높이 **`100dvh`**(폴백 h-screen) — 폰의 100vh 는 툴바를 숨긴 높이라 툴바가 떠 있으면 맨 아래 바가 그 뒤로 잘린다. `PriceAlerts` 를 한 번 마운트
    ├── main.tsx            pathname 으로 트레이딩·퍼즐(/b)·던전(/5m)·RTS(/s1)·상자깡(/c) 분기(라우터 없음, 동적 import). useSettingsStore 먼저 import(FOUC 방지). ⚠ /s1 만 StrictMode 안 씌움(이펙트 2회 실행이 rAF 루프를 두 벌 만든다)
    ├── index.css           Tailwind + 테마 CSS 변수 + @font-face + tabular-nums
    ├── types.ts            도메인 타입(Candle/Order/Position/PendingOrder/Side)
    ├── symbols.ts          심볼 38종(바이낸스∩OKX) + isVirtualSymbol(**이름 모양으로만** — 서버 사본과 같은 규칙. 가상 코인 목록은 서버가 준다, `useCoinStore`) + KRW_SYMBOLS(빗썸 원화 19종)/quoteOf/baseOf/**pairLabel**(화면 표기 'BTC/KRW' — `replace('USDT','')` 금지)/categoryOf + INTERVAL_GROUPS + KST_OFFSET(+9h)
    ├── format.ts           fmtPrice/fmtVol/precisionFromTick + 축약 헬퍼(§6)
    ├── services/
    │   ├── binanceRest.ts  초기 과거봉(스팟 REST) + 한국시간 0시부터의 테이커 매수·매도량과 0시 가격(`fetchDaySince` — 15분봉 taker buy volume·0시 봉 시가, 체결강도·호가 등락률용)
    │   ├── binanceWs.ts    kline + orderbookStream(`@depth<N>@100ms` 를 `BOOK_THROTTLE_MS`=200ms 로 솎음) + aggTradeStream. ⚠ **브라우저↔바이낸스 직결**이라 요청·D1 을 안 쓴다 — 갱신 주기를 예산과 무관하게 당길 수 있다(가상 코인은 반대, §6). ⚠ 셋 다 `retry` + **`repeat`**(정상 종료(complete)도 재연결 — 바이낸스는 24시간마다 끊는다)
    │   ├── okxRest.ts      OKX 시세(실제 코인 mark — 서버 체결가와 같은 소스)
    │   ├── bithumb.ts      빗썸 원화 마켓 **브라우저 직결**(CORS `*`, Cloudflare 0): 캔들(요청당 200·`to`=KST 문자열, 2h/6h/8h/12h/3d 는 롤업, **1s 없음**) · ticker 일괄 · 24h(구 API) · WS 한 소켓을 체결·호가가 공유 · 실시간 봉은 체결로 쌓음(경계 = 차트 마지막 봉 기준) · 체결강도·호가 등락률은 같은 소켓의 v1 시세(SIMPLE 형식 `abv`/`aav` = KST 0시부터 누적 매수·매도량, `pcp` = 전일 종가, 구독 즉시 첫 값, `bithumbDayStream`)
    │   ├── indicators.ts   차트 보조지표 순수 계산 32종(이동평균 SMA/EMA/WMA/HMA/VWAP 롤링·일간 · 밴드 BB/엔벨로프/켈트너/돈치안 · 추세 Ichimoku/PSAR/SuperTrend · 오실레이터 RSI/StochRSI/Stoch/KDJ/MACD/CCI/W%R/ROC/TRIX/AO/이격도/투자심리선 · 거래량 매물대/거래량 이평/OBV/MFI/CMF · ATR/ADX). ⚠ **식은 트레이딩뷰·바이낸스 기본과 같게**(유저가 거래소 차트와 대조한다) — SuperTrend 는 Pine `ta.supertrend` 그대로(뒤집힘은 **이번 봉의 조여든 밴드**와 비교, 첫 봉 하락; 예전엔 직전 봉 밴드와 비교해 0.8% 봉에서 한 봉 늦게 뒤집혔다), TRIX 는 로그 종가 3중 EMA 변화 × 10,000(bp), KDJ 는 K·D 50 시작 중국식 SMA. 새 지표·식 변경은 느린 교과서 식과 무작위 캔들로 대조할 것(2026-11-18 전 항목 상대오차 ≤1e-12). 입력=Candle[] 시간 오름차순, 출력=같은 인덱스 정렬(워밍업 null). Ichimoku 선행스팬은 길이가 n+kijun 이라 Chart 가 시간을 연장해 그린다. 매물대(`volumeProfile`)만 봉마다의 값이 아니라 **봉 구간 [from,to] 전체**를 가격대별로 모은 한 장(`PriceProfile` — 봉 거래량을 저가~고가에 **고르게** 퍼뜨린다(캔들엔 봉 안의 체결 분포가 없다), 양봉=매수·음봉=매도, POC=최대 칸, 가치 영역=POC 에서 큰 쪽 이웃을 한 칸씩 붙여 va% 까지, 맨 위·아래 칸은 끝을 열어 거래량이 새지 않게), 레전드 값은 `profileValues`(커서 칸 거래량은 추정치라 유효숫자 4자리)
    │   ├── indicatorDefs.ts 인디케이터 레지스트리(`INDICATOR_DEFS`): 타입별 라벨·**분류(`group` → 추가 메뉴 optgroup, `INDICATOR_TYPES_BY_GROUP`)**·패널(overlay=캔들 위 / own=하단 별도 패널 / **volume=거래량 막대 위**(축 'vol', 거래량을 끄면 같이 숨는다))·`titleOf`(레전드 제목 덮어쓰기)·선별 `labelOf`(파라미터로 바뀌는 약어)·`histColor`('sign' 0 위아래 / 'slope' 직전보다 커졌나 — AO)·`autoscale:false`(가격축 범위에서 뺌 — 엔벨로프 ±% 선이 1분봉 축을 넓혀 캔들을 눌렀다)·파라미터 정의(key/label/기본값/범위)·선 스펙(kind line/hist/dots/**value**(선 없이 레전드 값만), 스타일, 고정색, 값별 `format`)·기준선(RSI 70/30 등)·국면 판정(`states` — 봉마다 라벨 인덱스, `colorByState` 선은 점마다 라벨 색 + 레전드에 라벨. OBV = 기준선(OBV 의 EMA, 점선) 대비 유입/유출 × 가격 EMA 대비 위/아래 → 매집·끌어올림·정리·하락·반등. ⚠ 두 판정 모두 **히스테리시스**(`band`, 기본 0.5 = 자기 평균 편차의 0.5배를 벗어나야 뒤집음, 기준선 위아래 점선이 그 경계 — `legend:false` 선) — 실측 3.6만 봉에서 전환 23.9→11.4/100봉·1~2봉 잔떨림 62→31%, 사후 정답 일치 60.0→59.2%. 일치율 천장(~75%/성분)은 추정식을 바꿔도 안 오른다(원리적 지연) — 밴드를 더 키우면 지연만 늘어난다. ⚠ "유출·가격 위"는 끌어올림을 거쳤을 때만 정리, 하락 뒤면 반등(경로 의존). ⚠ OBV 는 누적값이라 0 을 기준선으로 쓰지 말 것 — 과거봉 로드마다 통째로 이동한다. ⚠ LWC 는 선분을 시작점 색으로 그어서 `stateLine` 이 점 i 에 i+1 의 국면 색을 넣는다)·**`profile`**(봉마다의 선 대신 **보이는 구간 전체**를 가격대별로 모아 가로 막대로 — 매물대. 이런 지표의 lines 는 전부 kind 'value')·값 포맷·compute. **Chart 는 이 표만 보고 그리므로 지표 추가 = 여기 한 항목 + indicators.ts 계산 함수**(Chart/스토어에 타입 분기를 새로 넣지 말 것)
    │   ├── profilePrimitive.ts 매물대 그리기 — LWC v4 시리즈 프리미티브(캔들에 `attachPrimitive` 한 개가 모든 profile 지표를 그린다). zOrder 'bottom'(격자·캔들 **아래** — 막대가 캔들을 안 가린다), 가격축 쪽에서 왼쪽으로 자라는 막대(매수=가격축 쪽·매도=바깥, 가치 영역은 진하게)·POC 전체 폭 실선·VAH/VAL 점선. **계산은 안 한다** — Chart 가 넘긴 결과를 `updateAllViews` 에서 좌표로 바꿔 그리기만(가격축을 끌어도 칸에 붙어 따라간다). `paneViews()` 는 같은 배열을 돌려줄 것(LWC 가 참조로 캐시)
    │   ├── hiLoPrimitive.ts   **보이는 구간 최고가·최저가 라벨**(OKX 식) — 캔들에 붙인 시리즈 프리미티브, zOrder 'top'. 매물대와 달리 **계산도 여기서**: LWC 가 팬·줌·새 봉·가격축 드래그마다 그리기 직전 `updateAllViews` 를 부르므로 거기서 `getVisibleLogicalRange()` 의 **중심이 화면 안인 봉**(ceil(from)~floor(to))만 훑어 고가 최대·저가 최소 봉을 찾는다(구독할 이벤트 없음). 봉 배열·가격 포맷은 Chart 가 getter 로 넘긴다(`candlesRef`·`precRef` — 정밀도가 바뀌어도 다음 그리기에 반영). 라벨 = 꼬리 끝에서 짧은 가로선 + 가격(10px, `ChartColors.mark` — 다크는 밝은 흰색·라이트는 먹색(축 글자 회색은 안 보인다는 제보) + 차트 배경색 테두리, 테마 변경 시 `setColors`), 봉이 화면 오른쪽 절반이면 왼쪽으로 뻗는다. 옵션 `hiLoMarks`(기본 켬). ⚠ 레전드와 안 겹치게 하는 건 프리미티브가 아니라 Chart 의 **캔들 가격축 위 여백**(아래 Chart.tsx)
    │   └── api.ts          백엔드 클라이언트(/api/*, credentials 포함). 요청마다 **20초 타임아웃**(액션이 한 줄 큐라 멈춘 요청 하나가 뒤의 주문·F8 을 전부 막았다 — 끊겨도 서버는 처리했을 수 있다는 문구). ⚠ 제한은 **본문(`res.json()`)까지** — 헤더 뒤 망이 끊기면 본문 읽기가 끝없이 기다렸다, 읽다 끊긴 걸 `{}` 성공으로 삼키지 말 것
    ├── hooks/
    │   ├── useMarkPrices.ts   현재+포지션 심볼 가격 1.2초 폴링. **소스=OKX**(서버 체결가와 동일), 실패 시 바이낸스 폴백. 가상 심볼 제외. 보유·미체결·**조건부·주문내역**·현재 심볼의 precision 도 없으면 1회 조회(가상·원화는 가격에서 파생 — 시세를 모르면 그 심볼 주문 가격으로 어림. 조건부·내역을 빼먹어 PEPE 트리거가 0.00 으로 보였다)
    │   ├── useTriggerPoll.ts  로그인 시 **2.5초** /api/state 재조회 = 서버 checkTriggers 클럭. in-flight 가드. ⚠ **탭이 숨으면 정지**(돌아오면 즉시 1회 — 숨은 탭 하나가 하루 3.4만 요청을 쓰던 것, 그동안의 체결은 cron). 가상 코인을 볼 땐 통합 폴링이 계정 상태를 싣으므로 상태가 4.5초(`VIRTUAL_STATE_MS`) 넘게 낡았을 때만(2.5초면 그 3초 주기에 매번 끼어들었다)
    │   ├── useTradeTape.ts    체결 테이프 → recentTrades. ⚠ 가상 코인은 교체 아닌 **`mergeTrades`**(서버가 최근 50건만 주므로 통째로 갈아끼우면 버퍼가 영영 50건). `MAX_TRADES`=400 은 클라 메모리(비용 0). ⚠⚠ **`spotPair === symbol` 일 때만 병합** — 심볼 전환 직후 첫 렌더엔 spotTrades 가 아직 이전 코인 것이라 대조 없이 병합하면 이전 코인 체결이 새 코인 버퍼에 영구히 남았다. ⚠ 대조·병합은 렌더 때 값이 아니라 **이펙트 실행 시점의 `useTradingStore.getState()`** 로(같은 커밋에서 useSpotPoll 의 spotClear 가 먼저 돈다 — OX→BTC→OX 에서 몇 분 전 OX 체결이 다시 들어갔다). `setSymbol` 은 테이프를 통째로 비운다(되돌아왔을 때 시간이 끊긴 테이프 방지)
    │   ├── useDayStats.ts     **오늘(한국시간 0시부터)** 통계 둘 — ①체결강도 = 매수 체결량 합 ÷ 매도 체결량 합(매일 0시 초기화, 유저 지정 — 롤링 24시간 아님) ②**호가 등락률 기준가** = 0시 가격(전일 종가, 업비트·빗썸 호가창과 같은 기준). 출처: USDT=바이낸스 15분봉(`startTime`=KST 0시, taker buy 합 + 0시 봉 시가) · 원화=빗썸 v1 시세 `abv`/`aav`/`pcp` · 가상=서버 1시간봉 24개(0시 이후 `buyVolume/sellVolume` + 0시 직전 봉 종가). REST 출처는 60초마다(0시 직후 한 번 더, 탭 숨으면 건너뜀), 사이엔 받은 뒤의 테이프 체결을 얹는다. 헤더 오늘 등락률도 쓰므로 **늘** 받는다(가상 코인 = 서버 요청 분당 1회) — 같은 심볼을 여러 곳이 쓰면 `loadBaseShared`(45초 캐시, 날이 바뀌면 버림)로 받기 한 번. ⚠ 당일 누적이라 고래 한 건이면 체결강도가 그날 0시까지 눌린다
    │   ├── useIsDesktop.ts    모바일 판정은 폭 767px 이하 또는 높이 500px 이하인 터치 화면. App의 2열 분기·OrderBook·OrderPanel·PositionsPanel·trading.css가 공유
    │   ├── useEquity.ts       평가자산(= 여유잔고 + Σ(증거금 + 미실현)) + 파산 여부 — 서버와 **같은 식**을 클라 한 곳에만(Header·RefillModal 공유)
    │   └── useSpotPoll.ts     현재 심볼이 가상일 때만 1초 **통합 폴링**(`?tick=`, 3틱에 한 번 `&state=1`). 이 폴링이 곧 봇 클럭. **탭 백그라운드면 정지**(§6). ⚠ **다음 요청은 직전 응답이 온 뒤 예약**한다(주기 = max(1초, 응답 시간), 한 번에 하나) — `setInterval(1초)` + "안 끝났으면 건너뜀"은 주기를 응답 시간의 **다음 정수 초**로 올렸다(응답 1.04초 → 2초 주기, 2026-12-09 "호가·체결이 2~3초 주기" 제보). 가상 코인을 **떠날 때도** `spotClear`(남겨 두면 돌아온 첫 렌더가 옛 목록을 지금 것으로 읽는다)
    ├── store/
    │   ├── useMarketStore.ts   symbol/interval/prices/precisions/connected/chartClickPrice+Nonce+priceTarget(클릭 가격을 받을 칸: ''=주문패널, 'close:<positionId>')
    │   ├── useChartStore.ts    차트 옵션(localStorage) — visibleBars, 토글류, bookRows(5~50/기본 10, `clampRows`), bookTogether, 체결 필터(`cleanLimit` 이 0/음수/NaN→null), tradeStrength. `indicators: IndicatorConfig[]`(`{id,type,params:Record<string,number>,visible}`) — 예전 `{period,mult}` 저장값은 load 시 params 로 마이그레이션. `addIndicator(type, params?)`(params = 이평선 묶음처럼 처음 값, 범위로 자름)`/removeIndicator/updateIndicator(id, params 패치)/toggleIndicator(id)`(visibility on/off — 삭제와 별개). `hLines`(심볼 → 수평선 `{id,price,alert}`, 심볼당 20개, 이 브라우저에만). `bookUnit`('qty'|'notional')·`bookLayout`('horizontal'|'vertical'). `hiLoMarks`(보이는 구간 최고·최저가 라벨, 기본 켬). `favIntervals`(툴바 즐겨찾기 타임프레임, 기본 1m·5m·15m·1h·4h·1d, 저장 순서와 무관하게 짧은 봉부터 — `cleanFavs`, 빈 배열은 "다 뺐다"라 기본값으로 되돌리지 않는다)
    │   ├── useSettingsStore.ts 테마+거래모드(easy/standard), setTheme 이 `dataset.theme` 도 갱신
    │   ├── useCoinStore.ts     가상 코인 목록(계정 응답의 `coins`) — `phaseOfCoin`·`coinPhase`·`isOpenCoin`. 응답마다 다른 isolate 가 답하므로 **`at`(목록을 읽은 시각)이 더 새 것만** 받는다
    │   └── useTradingStore.ts  서버 상태 캐시 + 액션 + spotBook/spotTrades(표시용). **⚠⚠ 거래 액션은 전부 한 줄 큐(`enqueue`/`action`)로 차례로 나간다** — 눌린 건 버리지 않고 서버엔 동시에 안 보낸다(동시면 물타기 병합 "읽고→덮어쓰기"가 경합해 증거금은 두 번·수량은 한 번). `busy` = 줄에 남은 액션 있음. 새 거래 액션도 반드시 `action()` 으로. 응답의 `notice`(부분 체결 안내)는 `notice` 상태로 8초(`OrderPanel` 이 error 자리에 중립색). **체결 목록은 `dripTrades` 가 0.1~0.25초 간격으로 한 건씩** 흘려보낸다(§6, 비용 0). ⚠ 새 체결 식별은 **`createdAt`**(테이프 `id` 는 폴링마다 바뀜). 코인 전환 시 `spotClear` 가 타이머를 지울 것. `spotPair` = 호가·체결이 어느 코인 것인지 — `applySpot` 은 현재 심볼이 아닌 응답(전환 직전에 보낸 폴링)을 버린다. ⚠ **액션보다 먼저 보낸 폴링의 계정 상태는 버린다**(`lastActionAt` — 늦게 도착한 옛 응답이 방금 청산한 포지션을 되살려 보이게 했다), 폴링끼리도 **마지막으로 반영한 응답보다 먼저 보낸 것**은 버린다(`lastStateSentAt`). ⚠ 로그아웃 판정은 **줄 선 시각**(`queuedAt`) — 차례가 온 시각과 비교하면 늘 거짓이라 로그아웃 뒤에도 줄에 남은 주문이 나갔다(`convert` 도 같은 규칙, 실패 사유는 `showError` 8초). ⚠ `dripTrades` 는 **같은 ms 체결을 스텝 경계에서 가르지 않는다**(`alignTie` — 갈리면 mergeTrades 의 `time > lastAt` 가 나머지를 버렸다, 40건 중 11건). 통합 폴링은 응답의 가장 새 봉이 바뀌면(서버에서 새 봉이 열림) **다음 폴링에서 2봉**(`refetchPrev` — 봉 수를 도착 시각으로 정해, 경계에 걸친 요청이면 이전 봉의 마지막 ~1초를 다시 안 받았다)
    └── components/
        ├── RefillModal.tsx      파산 팝업 — 평가자산 ≤0 이면 자동(**포지션이 없으면 1 USDT 미만**, `useEquity REFILL_DUST_USDT` = 서버 같은 이름 상수). 판정은 `useEquity` 하나만(**두 지갑 합산**). 닫으면 **0 을 벗어날 때까지** 다시 안 뜸
        ├── TradeDialog.tsx     설정·랭킹·환전·리필·VIP 공통 대화상자. `role="dialog"`로 거래 단축키를 차단한다.
        ├── ConvertModal.tsx     USDT↔원화 환전(헤더 "⇄ 환전"). 환율·수령액은 미리보기, 열려 있는 동안 환율을 직접 받는다. 공통 TradeDialog에서 닫기 버튼을 고정하고 본문만 스크롤한다(최대 90dvh)
        ├── VipModal.tsx · VipBadge.tsx  VIP 진행도·뱃지 — 기준표는 서버(loadState.vipTiers)
        ├── Logo.tsx            워드마크 — 15×3 픽셀아트 인라인 SVG(currentColor). 높이 3의 배수, 폭 w-auto(§6)
        ├── Login.tsx           이름+패스코드 로그인/가입
        ├── Header.tsx          심볼/현재가 + **오늘 등락률**(0시 기준가 대비 — 호가창 등락률과 같은 `useDayStats`, 폰은 가격 아래 작게)/평가자산/리필(평가자산≤0 일 때만)/랭킹/설정/로그아웃. PC 시장 요약도 같은 통계·테이프를 사용. 모바일은 더보기 메뉴로 계정 기능을 연다
        ├── CoinAdmin.tsx       **코인 관리**(계정 메뉴, `coinAdmin` 인 계정에만 — 지연 로드) — 상장(지금/시각 지정)·상폐(지금/1시간/24시간/시각 지정)·예약 취소. 시각 입력은 기기 시간대와 무관하게 **한국 시간**으로 읽는다. 되돌릴 수 없는 것만 확인창에서 그렇다고 말한다
        ├── Listing.tsx         **가상 코인 상장·상폐 표시** — `useCoinPhase(symbol)`(단계가 바뀔 때만 다시 그림 — 폴링·주문 차단용) · `useListing(symbol)`(남은 초까지) · `ListingOverlay`(차트 자리 — 상장 카운트다운 / 상폐 안내와 정산가, ⚠ **z-[15]** = 차트 범례 z-10 위·드롭다운 배경 z-20 아래 — z-30 이면 심볼 목록을 가렸다) · `DelistNotice`(차트 위 상폐 예정 띠) · `DelistBadge`. 시각이 되면 저절로 다시 그려 `useSpotPoll` 이 시작하거나 멈춘다(기기 시계 기준 — 서버가 몇 초 어긋난 요청은 빈 값·403)
        ├── PriceAlerts.tsx     수평선 가격 알림 — 🔔 켠 선을 현재가(`useMarketStore.prices`)가 **지나가면**(직전 값 < 선 ≤ 지금, 반대도) 토스트·짧은 소리·진동 후 그 선의 알림을 끈다(한 번만). 선 위에 정확히 있다 떠나는 건 안 울린다(현재가에 그은 직후 울리지 않게). 브라우저 안 알림이라 앱을 보고 있을 때만(서버 알림 아님). 폰=화면 아래(거래 바 위 `bottom-24` — 바를 가리지 않게), PC=차트 위, z-[48](전체화면 위·모달 아래)
        ├── SymbolSelect.tsx    실제 38종 + 가상 + 원화를 **같은 목록·같은 정렬**로 + 검색(심볼·'BTC/KRW'·한글명) + 분류 필터(전체/USDT/KRW/가상, localStorage). 이름·가격 정렬은 **분류(USDT→KRW→가상)로 먼저 묶고** 그 안에서 정렬(24h% 는 분류 무관). 가상 코인 가격·24h변동 = **`/api/spot?stats=1` 한 요청에 전 코인**(2026-11-20 — 예전엔 코인마다 `?candles=1&interval=1h&limit=24` 라 열어 둔 동안 5초마다 코인 수만큼 요청이 나갔다; 서버 `loadVirtualStats` = batch 한 번, 코인당 3행, 봇은 안 굴린다), 원화=빗썸 직결. `statOf(sym)` 이 소스만 분기. 가격 정렬은 원화를 뒤로 모은다(단위가 달라 섞으면 무의미). **★ 관심 심볼**(`ox64_symbol_favs_v1`, 필터 '★ 관심') — 줄 = ★ 버튼 + 고르기 버튼(버튼 안에 버튼 금지). PC 는 검색창 ↑/↓·Enter. ⚠ 열 때 검색창 자동 포커스는 `(pointer: fine)` 일 때만 — 폰은 화상 키보드가 목록 절반을 가렸다
        ├── OrderBook.tsx       호가/체결 탭. ⚠ 상하 배치 가운데 줄 **스프레드는 실제 남은 호가끼리**(마지막 체결가 빈 행 `phantom` 제외 — 가상 코인에서 늘 좁게 보였다), 빈 행이 반대쪽 최우선 호가를 넘으면 끼우지 않는다(실제 코인은 호가 솎음 200ms 사이 체결이 먼저 와 교차돼 보였다). 배치는 `bookLayout`(좌우 = 매수 좌·매도 우 / **상하 = 매도 위(최우선매도가 가운데 쪽, 뒤집어 아래 정렬)·현재가 줄·매수 아래**, 높이 = 행 수×2 + 22px). 수치는 `bookUnit`(코인 수량 ⇄ 총금액, 호가·체결 헤더 단위 버튼 — **체결 목록도 같은 단위**) — 묶을 때 총금액은 Σ가격×수량으로 따로 합산(묶음가×수량 근사 금지). **마지막 체결가 행에 테두리**(테이커 매수→매도 쪽 행, 매도→매수 쪽, 묶음이면 snapToGrid 로 같은 묶음; 그 호가가 체결로 다 먹혀 사라졌으면 **수량 "—" 빈 행을 가격 순서 제자리에 끼워 넣는다**(`withLastTrade`) — ⚠ 가상 코인은 체결이 그 단계를 소진한 뒤 사다리가 한 칸 너머에서 시작해서, 끼워 넣기 없이는 테두리가 0% 로 안 보였다(실제 코인은 90~100% 행이 남음). 방향 모르는 체결은 끼워 넣지 않음) — 체결 테이프 맨 앞 객체가 바뀔 때마다 overlay 의 key 를 올려 **같은 가격 연속 체결도 매번 깜빡**(`.trade-blink`, reduced-motion 이면 정지). **호가 목록 높이 = 실제 단계 수**(묶어보기·거래소 단계 상한으로 생긴 빈칸은 압축, `useStickyCount` — 늘 땐 즉시, 줄 땐 1.5초 유지, 심볼·묶음·행 수·배치가 바뀌면 즉시). 체결 목록은 여전히 고정 높이. 내 미체결 가격대 강조(서버 `mine`). 체결 행은 가격·수량 모두 테이커 방향 색. Standard+옵션(orderBook) 둘 다 켜야 표시. PC(`useIsDesktop`)에서 `bookTogether` 면 호가·체결 상하 함께 — `useIsDesktop` 은 App.tsx 2열 분기와 **같은 경계**. ⚠ 훅을 `옵션 && useIsDesktop()` 처럼 단축 평가 뒤에 두면 훅 개수가 바뀌어 터진다. 높이=`행 수 × var(--book-row)` — ⚠ 체결은 **maxHeight 가 아니라 height 고정**(체결이 흘러들 때 패널이 오르내림), 호가는 실제 단계 수만큼이되 줄어들 땐 1.5초 기다린다(단계 수가 틱마다 흔들려도 안 오르내리게). 행과 목록 모두 `trading.css`의 `--book-row`를 사용한다. 강세/약세 레벨(tradeStrength): ⚠ 틱 방향이 아니라 **"이 가격이 싼가/비싼가"** — `strengthAt` 이 그 체결 **직전 120건의 중앙값/MAD(robust)** 대비 z(평균은 스윕 프린트가 잣대를 부풀림), z→레벨은 **꺾은선**(z=2.5 까지 선형 30, 위는 로그 압축으로 z=600 에서 50), 가격 칸 배경에 **왼쪽에서** 자라는 바. 수량 칸 막대는 레벨이 아니라 **체결 크기**(보이는 행 최대 = 전체 폭, 나머지 **정비례**, 값은 화면 단위 그대로 — 수량 또는 가격×수량, 색 = 테이커 방향 upDim/downDim)이고 **오른쪽에서** 자란다(전체 폭 = 가격 숫자 오른쪽 끝 바로 뒤 ~ 수량 숫자 오른쪽 끝 — 칸을 `-ml-2 pl-2` 로 열 간격만큼 늘린다, 행 gap 을 바꾸면 같이). 둘 다 `tradeStrength` 토글. 기준은 **trailing**(행마다 자기 시점), **표시할 행에 대해서만**, 창은 **필터 이전 원본 테이프**에서. **체결강도**(= **오늘(한국시간 0시부터)** 매수 체결량 합 ÷ 매도 체결량 합 × 100, 매일 0시 초기화 — 건수가 아니라 수량, 100% 초과 매수색·미만 매도색)는 체결 헤더에(16px), 계산은 `hooks/useDayStats.ts`. **호가 가격 오른쪽 = 0시 기준가(전일 종가) 대비 등락률**(부호 색, 배치와 무관하게 소수 2자리 — 좌우 배치(모바일)에서 칸이 좁으면 등락률이 먼저 잘리고 가격·수량은 다 보인다, 상하 배치 가운데 현재가 줄에도), 기준가를 모르면 비운다. ⚠ 클라 테이프 400건으로 세던 첫 구현은 고래 몇 건에 5~400% 를 오갔다 — 창을 줄이지 말 것. ⚠ 가상 코인은 봇이 공포 극단(sentiment −1)이면 `buyProb` 가 0.05~0.15 라 실제로 낮게 나온다(식이 아니라 봇 쪽 문제)
        ├── Settings.tsx        거래 탭에 **포지션 모드 = 원웨이(고정, 헷지는 비활성 표시만)**. **탭 3개**(화면: 테마·차트 색·폰트 / 호가·체결: 행 수·배치(좌우/상하)·PC 함께 보기·체결 필터·강세/약세 / 거래: 거래모드). 마지막 탭은 localStorage. 모달 `max-h-[90dvh] overflow-y-auto`, 탭 바는 sticky
        ├── Clock.tsx           KST 시계(자체 상태만 갱신). Chart 툴바 우측
        ├── IntervalPicker.tsx  타임프레임(트레이딩뷰식) — 즐겨찾기만 가로 바(좁으면 가로 스크롤, `.no-scrollbar`) + ▾ 그룹 목록에서 선택·★ 토글. 즐겨찾기 아닌 현재 인터벌은 바에 점선으로 임시 표시. `supports` 로 심볼별 불가 인터벌(원화=1s) 제외. ⚠ 드롭다운은 overflow 바 **밖**에 둔다(안에 두면 잘린다)
        ├── Chart.tsx           **⚠ 캔들을 직접 폴링하지 않는다** — 통합 폴링이 스토어에 넣은 봉을 구독만(과거봉 lazy 로드만 자기 요청). ⚠ 실제·원화 코인의 **실시간 구독은 과거봉 setData 뒤에**(먼저 구독하면 첫 체결로 만든 봉이 과거봉을 이겨 그 기간 내내 현재 봉이 틀렸다). ⚠ 주문선 취소(X) 버튼은 **차트 안(0 ~ 시간축 위)에 보이는 가격만**(⚠ 가격선 **라벨도** 화면 안일 때만 켠다 — `syncLineLabels`, 2026-11-20: LWC 는 가격축 폭을 잴 때 화면 밖이라 안 그려지는 라벨까지 재서, 잔고가 큰 계정의 숏 청산가(8×10⁴⁹)가 GN 가격축을 빈 칸으로 넓혔다. 새 가격선을 만들면 `priceLines`·`hLineRefs` 에 넣어 이 동기화를 타게 할 것) — `priceToCoordinate` 가 화면 밖 가격도 외삽해 돌려줘서 먼 지정가의 X 가 차트 밖으로 삐져나와 주문·포지션 패널 위에 떠 있었다(2026-11-02). ⚠ 매매 마커는 **그 체결이 속한 봉의 시작 시각**으로(LWC 는 "그 시각 이후 첫 봉"에 붙인다 — 한 봉 늦게 찍혔다), 불러온 구간 밖 주문은 뺀다(`barsKey` 가 바뀌면 다시 맞춘다), 청산·강제청산은 반대 방향 화살표. ⚠ 카운트다운은 **마지막 봉 시작 + 인터벌**(1w 월요일·1M 달력 월·빗썸 KST 정렬 — `now % sec` 금지). 연결 표시는 **신선도**(8초). **캔들 가격축 위 여백 = 레전드 높이**(`fitTopMargin` — 레전드 아래 끝 + 10px ÷ 차트 높이, 6~35%, ResizeObserver 로 레전드·차트 크기 변화마다; 모바일은 레전드가 2~3줄로 접혀 고정 6% 면 최고가 라벨이 레전드 글자와 겹쳤다. ⚠ 크로스헤어로 훑는 동안엔 안 바꾼다(줄 수가 오가면 캔들이 튄다) — 빠질 때 반영. 아래 여백은 하단 패널 스택에서, 둘은 `applyRightMargins` 하나로 적용). **전체화면**(차트 더블클릭·더블탭·툴바 버튼, `expanded`): 컴포넌트를 옮기지 않고 루트를 `fixed inset-0 z-[45]` 로(포털로 옮기면 차트가 다시 만들어진다, z-45 = 토스트 위·모달 아래) + `document.documentElement.requestFullscreen()`(엘리먼트만 올리면 리필 팝업 등 모달이 안 보인다, 거부되면 CSS 만). ⚠ requestFullscreen 은 입력 핸들러 안에서만 되므로 이펙트에서 부르지 말 것. 나오기 = 다시 더블클릭·버튼·Esc(브라우저 전체화면을 빠져나오면 `fullscreenchange` 로 함께). ⚠ **차트 클릭 → 지정가 전달은 `CLICK_DEFER_MS`(250ms) 미뤘다가** 더블클릭이 오면 버린다 — LWC 는 더블클릭의 첫 번째를 클릭으로 주므로 바로 보내면 전체화면에 들어가는 것만으로 지정가 탭 가격이 덮어써진다. LWC v4: KST+9·OHLCV 레전드·보이는 구간 최고/최저가 라벨(`HiLoPrimitive`)·카운트다운(우측 가격축 현재가 라벨 아래, `priceToCoordinate`+`priceScale('right').width()`)·B/S/L 마커·평단선+청산가선·SL/TP선·지정가/조건부 주문선(X 버튼)·차트 클릭→지정가·테마 재도색. 인디케이터는 레지스트리(indicatorDefs) 기반 — 선마다 시리즈 1개(`Map<id, Map<lineKey, series>>`), own 패널 지표는 `priceScaleId=ind.id` 로 하단에 자동 스택([캔들]/[패널들]/[거래량], 높이는 개수로 나눔), 숨김은 `series.applyOptions({visible:false})`(삭제 아님, 레전드·패널 배치에서도 제외). null 은 whitespace 로 넣어 선이 끊긴다(SuperTrend 국면 전환·워밍업). **매물대(`def.profile` 지표)는 시리즈가 아니라 캔들에 붙인 `ProfilePrimitive` 하나로** — `refreshProfiles` 가 보이는 논리 구간(반쯤 걸친 양 끝 봉 포함)으로 다시 세고, syncIndicators 끝(새 봉·설정·테마)과 `subscribeVisibleLogicalRangeChange`(팬·줌, rAF 로 프레임당 1회)에서 부른다. ⚠ 레전드 POC/VAH/VAL 은 **값이 바뀔 때만** setState(팬하는 동안 프레임마다 Chart 를 다시 렌더하지 않게), 커서 가격대 거래량·매수 비중은 크로스헤어에서 `coordinateToPrice` 로. 매물대를 안 쓰면 `refreshProfiles` 는 아무것도 안 한다. 옵션 패널: 지표 행마다 👁 토글·파라미터 입력(def.params 자동 생성)·삭제, 추가는 분류별 optgroup 셀렉트 + 이평선 묶음(SMA 5·20·60·120) + 이 심볼의 수평선 목록. ⚠ **파라미터 칸은 `ParamInput`(입력 중 글자를 따로 든다)** — 칸 값 = 스토어 값이던 시절엔 비우는 순간 최솟값으로 바뀌고(20 지우고 50 → 150) "2." 이 0.5 로 튀어 소수를 못 쳤다. 범위 안이면 치는 대로 반영, 떠날 때 잘라 확정. ⚠ **폰에선 드롭다운(지표·옵션, 타임프레임 ▾)을 버튼이 아니라 툴바(relative) 폭에 맞춰 연다**(버튼 기준 w-80 은 화면 오른쪽 밖으로 잘려 체크박스가 안 보였다) — 래퍼는 `md:relative`. 툴바는 줄바꿈 금지(폰은 "지표"·시계 숨김). **하단 패널 배치 = `applyPaneLayout`**: 하단(패널+거래량) 합계 ≤ `BOTTOM_SHARE_MAX`(50%, 패널 3개↑면 거래량 15→10%), 패널 맨 위 `PANE_LEGEND_PX` 는 그 패널의 **이름·값 자리**(트레이딩뷰식, 경계선 포함 — 오실레이터 값은 맨 위 레전드에 넣지 않는다: 폰에서 레전드가 불어나 캔들을 덮었다), 높이가 바뀌면(fitTopMargin) 다시. 패널이 한 줄보다 낮으면 이름표는 생략. ⚠ **캔들 영역 아래(거래량·패널)를 누른 클릭은 가격 클릭이 아니다**(지정가·수평선 둘 다 무시 — 외삽된 엉뚱한 가격이 들어갔다), 주문 X·수평선 버튼도 캔들 영역 안에 보이는 것만. **수평선**(`drawMode` — 툴바 버튼 → 다음 클릭 한 번이 지정가 대신 선, Esc·심볼 전환으로 취소): 캔들 가격선(`HLINE_COLOR`, 제목 없음 — 오른쪽 끝에 ×·🔔 버튼이 얹힌다). **최신으로** 버튼: ⚠ LWC 애니메이션(scrollToRealTime·관성 스크롤)은 마지막 위치를 보이는 구간 구독에 알리지 않는다 — 이벤트가 멎고 300ms 뒤 실제 구간을 다시 읽고, 누른 직후 1.1초는 띄우지 않는다. ⚠ 가격축은 LWC 가 다음 프레임에 다시 맞추므로 구간 변화 시 버튼 재배치를 rAF 로 한 번 더. 가상 심볼 표시범위는 최초 로드 때만(매 폴링 재설정하면 줌 리셋)
        ├── TradeToasts.tsx     **모바일** 거래 메시지(체결 안내 `notice`·실패 사유 `error`) 토스트 — 헤더 바로 아래 `fixed`(포털, z-40 = 모달 아래), 탭하면 닫힘, 수명은 스토어 8초. ⚠ 모바일에서 메시지를 주문 패널 롱/숏 버튼 위에 끼워 넣지 말 것(뜰 때마다 버튼이 밀려 오탭 — 제보). PC 는 OrderPanel 인라인 그대로
        ├── OrderPanel.tsx      지정가 탭 **분할 주문** 토글(시작가·끝가·수량만 → `limitRange` · **분할 수는 입력받지 않는다**(자동, `autoSplitCount` 미리보기 = 서버 `autoRangeCount` 와 같은 식), 명목가는 평균가, 차트 클릭은 시작가→끝가 순) · 보유 포지션이 있으면 정보란에 "보유 (원웨이)" — 반대 주문은 청산부터. **F9=롱·Buy / F10=숏·Sell**(버튼과 같은 submit, window keydown, 반복 무시, F10 기본동작 차단 — ⚠ OrderPanel 을 두 번 마운트하면 주문이 두 번 나간다) · **모바일 거래 바**(`mobileBarSlot` 을 받으면 패널 안 롱/숏은 숨기고 그 자리에 포털로 — 같은 버튼 두 벌 금지): 롱/숏(같은 `submit`) + **무엇이 나갈지 한 줄**(주문 유형·수량·레버리지·SL/TP, 수량 0 이면 빨강 — 누르면 주문 폼으로 스크롤) + 이 심볼에 포지션이 있으면 손익(ROE)·**청산**(`CLOSE_ON_SCREEN_EVENT` → PositionsPanel 의 F8 과 같은 함수 — 청산 로직을 바에 복제하지 말 것). 상장 전이면 카운트다운. ⚠ 모달(`role="dialog"`)이 떠 있거나 조합키면 F8/F9/F10 무시(`src/hotkeys.ts` — **새 모달 오버레이엔 `role="dialog"` 필수**). ⚠ **심볼이 바뀌면 지정가·트리거가·재무장가·SL/TP 를 비운다**(지금 탭이면 새 현재가로 채움 — BTC 의 60,000 트리거가가 OX 에 남아 "이하" 조건부가 즉시 발동했다). ⚠ **수량·비중(슬라이더)은 그대로 둔다**(비우면 코인을 바꿀 때마다 다시 쳐야 한다 — 제보) — 금액 단위 수량만 결제통화가 바뀌면(원↔USDT) 환율로 같은 금액으로 바꾼다(환율 모르면 비움). SL/TP 는 Standard 일 때만 주문에 싣는다(Easy 에서 숨은 옛 값 금지). **연타 = 누른 횟수만큼 주문**: ⚠ `busy` 로 막지 말 것(예전엔 처리 중 입력을 버려 연타가 씹혔다) — 스토어 큐가 차례로 보낸다(useTradingStore `enqueue`) · Easy=슬라이더+롱/숏 / Standard=시장가·지정가·조건부 탭+SL/TP+수량(코인/USDT). **⚠ 수량 진실원본은 입력칸 문자열(`amtInput`)이고 코인 수량은 `sizeCoin` 파생**(반대로 두면 왕복 정밀도가 깨져 USDT 입력이 튄다). 레버리지는 슬라이더 + **빠른 선택(`LEVERAGE_PRESETS`) + −/+**(폰에서 1~250 슬라이더 한 칸 ≈ 1px 라 20x 를 못 맞췄다), 비중은 **10/25/50/75/100% 빠른 선택**. Standard 에서 수량을 직접 치거나 레버리지를 바꾸면 비중 표시를 그 수량에 맞춘다(`pctOfAmount` — 가용 초과면 "100%+" 빨강). F9/F10 표시는 PC 만. ⚠ **현재가와 2배 넘게 벗어난 지정가는 확인창**(`src/limitGuard.ts confirmFarLimit`, 2026-11-28 — 위로 2배 초과·아래로 절반 미만, `window.confirm`. 지정가·분할 양 끝·포지션 패널 지정가 청산·미체결 **가격** 수정이 같은 함수. 거부가 아니라 확인 — 자릿수를 잘못 친 가격 방지. 불리한 쪽(비싼 매수·싼 매도)은 실제 코인이면 지정가 그대로 체결된다고 문구로 경고) · OXUSDT 도 같은 컴포넌트
        ├── PositionsPanel.tsx  포지션 탭 위 요약 줄 = 지갑별 미실현 합계 + **전부 청산**(확인창 → 스토어 `closeAllPositions`). ⚠ 전부 청산은 **줄 맨 뒤에서 기다리지 않는다**(2026-11-20 제보 "안 먹힌다" — 운영에선 가상 코인 주문 하나가 ~2.7초라 롱 15번 연타 뒤 누른 청산이 40초 뒤에야 나갔고 그동안 포지션이 커졌다): 아직 차례가 안 온 **진입** 주문(시장가·지정가·분할·조건부 — `action(…, entry=true)`)은 `entryEpoch` 로 버리고, 지금 처리 중인 한 건 뒤에 **그때의** 포지션 목록을 하나씩 청산한다. 새 진입 액션을 만들면 `entry=true` 를 꼭 넘길 것. ⚠ **PC(`useIsDesktop`)=표 / 모바일=카드(여러 줄)** — 두 레이아웃이 셀 렌더 함수(posSideBadge·slTpView·pnlView·closeControls·pend*·cond*)를 공유한다(한쪽에만 칸을 더하면 다른 쪽에서 사라진다, `useIsDesktop`). **F8 = 보고 있는 심볼의 포지션 청산**(그 행 "청산" 버튼과 같은 `pressClose` — 입력해 둔 수량·지정가 그대로, 원웨이 이전에 연 롱·숏이 둘 다 있으면 둘 다, 리스너 1개+ref). 청산도 처리 중에 눌린다(큐) — 단 **같은 포지션의 전량 시장가 청산이 이미 줄에 있으면 거른다**(`fullClosing` — 두 번째는 "포지션 없음" 에러일 뿐) · 포지션(행 아무 데나 누르면 그 심볼로 이동 — 행 안의 버튼·입력·슬라이더는 제외, 보고 있는 심볼 행은 옅게 강조 ·청산가 `fmtPriceShort`·부분청산 입력+비중 슬라이더(진실원본은 입력칸, 슬라이더는 `closePctOf` 파생; 빈칸=전량) ⚠ **전량 청산은 빈칸일 때뿐** — "0"·"."처럼 양수가 아닌 값은 아무것도 안 한다(예전엔 전량으로 떨어졌다), 슬라이더 0% = "0"·지정가 청산 입력(비우면 시장가, 포커스 시 차트 클릭 가격 수신)·SL/TP 편집) / 미체결(reduce-only 뱃지) / 조건부 / 주문내역
        └── Leaderboard.tsx     자산 순위 모달(5초 폴링) + 거래소 수수료 수익(유저분/봇분)
    └── puzzle/                 ── 퍼즐게임(/b, §7) ── api.ts(별도 번들) · usePuzzleStore.ts(open() 은 로컬 보드에 결과만 이어붙임 — 끝난 판이 안 사라지게) · PuzzleLogin · Board(연 칸만 그림) · PuzzleApp
    └── sc/                     ── 미니 RTS(/s1, §9) — **서버·로그인 없이 전부 클라이언트** ── types(타일 24px·맵 64×64·틱 30Hz) · data(유닛 4·건물 5, 밸런스는 여기만) · map(180° 대칭·연결성 보장·안개) · pathfind(A*, 유닛은 장애물 아님) · game · ai(0.5초 판단, owner 인자로 AI 대 AI) · render(전부 도형) · Hud · ScApp(rAF 루프, HUD 8Hz)
    └── dungeon/                ── 5분 던전(/5m, §8) ── api(playCards 여러 장 한 요청) · data(표시 메타 + planAutoPlay — 덱·판정은 서버) · useDungeonStore(**적응형 폴링** 진행 0.5s/로비 1s/종료 2s/방 없음 4s, 같은 응답이면 setState 스킵) · Login · Rules(+IconLegend) · EventLog · Lobby · GameBoard · Card · DungeonApp
    └── crate/                  ── 상자깡(/c, §10) ── api(⚠ 확률·가격·가치는 **서버 응답 그대로**) · data(등급색·fmtG·fmtP) · crate.css(0.2~0.7초) · useCrateStore(개봉 결과는 같은 보상끼리 **합산**) · Login · OpenStage · Shop(확률 공시) · Inventory(드래그 머지, ⚠ 포인터 좌표를 리렌더에 안 태움) · Collection
```

## 3. 데이터 흐름

```
시세(표시 전용):
  바이낸스 스팟 REST ─(초기 500봉)─► Chart.setData()
  바이낸스 스팟 WS   ─(RxJS kline$)─► Chart.update()
  OKX REST(1.2s)     ─(useMarkPrices)─► useMarketStore.prices (현재가/PnL mark)

거래(서버 권위):
  Login ──POST /api/login──► [세션쿠키]
  OrderPanel ──POST /api/order {symbol,side,size,leverage}──► functions/api/order.ts
                                                                │ 서버가 OKX 호가창 받아 walking
                                                                │ 증거금/손익 계산·검증
                                                                ▼
                                                            D1 (users/positions/orders) 원자 갱신
                                                                │
  useTradingStore ◄──(갱신된 state 응답)────────────────────────┘
  Leaderboard ──GET /api/leaderboard──► 전 유저 equity(잔고+미실현) 순위
```

- **차트 시세 = 바이낸스 스팟**(REST `api.binance.com/api/v3/klines`, WS `stream.binance.com:9443`; 선물 WS 는 지역에 따라 막힘). **클라 시세는 표시 전용** — 체결가는 서버(`_shared.fetchPrice`)가 따로 받는다.
- **원화 심볼(BTCKRW 등) = 전부 빗썸** — 차트·호가·체결·mark 는 브라우저↔빗썸 직결(`services/bithumb.ts`), 서버 체결가는 `fromBithumb`(원화 심볼 전부 + 환율을 **한 요청**으로). ⚠⚠ **Cloudflare 홍콩(HKG) 엣지에선 빗썸·업비트 요청의 30~70% 가 무응답**(나쁜 구간엔 몰려서, 헤더·엔드포인트 무관 / 도쿄 NRT 는 전부 ~100ms, 2026-09-24 운영 실측) — 한국발 요청이 HKG 로 가는 일이 있어 단발 요청이면 환전·원화 주문이 자주 실패했다. 그래서 `hedgedJson` 이 0/0.4/1.0/1.8초에 최대 4번 띄워 먼저 성공한 걸 쓰고(평소 외부 호출 1회, 최악 4회), 환율만 필요하면 업비트 KRW-USDT 와 경주, 원화 시세가 실패하면 환율은 업비트로, 그래도 없으면 isolate 캐시(시세 5초·환율 5분). 개선 후 HKG 실측 시세·환율 각 18/18(최악 ~2초). 원화 코인 시세의 예비 거래소는 없다.
- **⚠ 서버 시세 = OKX → Coinbase → 바이낸스미러 폴백**(바이낸스는 Worker egress IP 를 403 차단). OKX(`BASE-USDT`) 우선, Coinbase(`BASE-USD`, USD≈USDT) — 새 심볼 추가 시 두 매핑 확인. `timedFetch`(2.5s) 로 느린 소스는 즉시 다음 폴백.
- **⚠ 실제 코인 mark(현재가/PnL) = OKX, 차트 캔들만 바이낸스**: 서버 체결가가 OKX 인데 클라 mark 가 바이낸스면 코인별 0.005~0.3% 어긋나 고배율에서 진입 즉시 손익이 튄다(200배면 0.05% 도 10% ROE). `useMarkPrices` 가 OKX 로 채우고 open 응답의 `markPrices[symbol]`(= 서버 mark, `fetchPrice`)로 시드 — ⚠ 체결가로 시드하지 말 것(실제 코인 체결가는 호가를 먹은 평균이라 mark 보다 슬리피지만큼 불리하고, 그 차이가 곧 진입 직후 미실현손익이다, §4). **차트 WS(klineStream)는 캔들만 그리고 `setPrice` 하지 않는다**. ⚠ 가상 코인도 차트는 `setPrice` 안 한다(2026-09-23) — 봉 종가는 마지막 체결가(bid/ask)라 공정가와 반 스프레드 다르다. 헤더 현재가는 `?tick=` 응답의 `mark`(봇 공정가 = 서버 판정과 같은 값)를 `spotTick` 이 넣는다. 캔들은 바이낸스 유지(전 인터벌 — OKX 는 8h 미지원).
- **가격 정밀도(심볼별)**: `binanceRest.fetchPricePrecision`(`PRICE_FILTER.tickSize`) → 차트 `priceFormat` + `useMarketStore.precisions[symbol]` → 모든 가격 표기는 `fmtPrice(v, precisionOf(...))`. ⚠ 차트가 "현재 심볼"만 채우면 다른 심볼 포지션이 소수 2자리 폴백 → `useMarkPrices` 가 보유·미체결·현재 심볼 전부 채운다(**가상 심볼은 가격에서 파생** — 유효숫자 4자리라 `setPrice` 가 매 갱신 계산, §4).
- **⚠ 거래량 히스토그램 색은 캔들 색에서 파생**(`volColors`/`withAlpha`, alpha 0.45) — 하드코딩하면 테마를 바꿔도 거래량만 옛 배색. **⚠ 색이 데이터 포인트에 박혀 `applyOptions` 로 안 바뀐다** — 테마 변경 이펙트가 `syncIndicators()` 를 다시 불러 전체를 새로 그린다.
- **⚠ 과거봉 lazy 로드는 실제 심볼·OX 양쪽 모두**. OX 는 `api.spotCandles(interval, 500, oldest*1000)`(서버 `loadSpotCandles` 가 `endTime` 으로 `bucket < ?` 페이지네이션). **<60s 는 영속 캔들이 없어 `endTime` 이 오면 빈 배열**(최신 구간을 다시 주면 무한히 덧붙인다). **⚠ 폴링이 과거봉을 덮어쓰지 않게 병합**(최신 구간만 교체). 초기 로드 후 `setVisibleLogicalRange` 로 **최근 ~38봉**(visibleBars), `from<10` 이면 과거 500봉 prepend + 오프셋으로 뷰 보존, `loadingMore`/`noMore`(fresh<450=끝) 가드.
- **차트 시간축은 KST(+9h) 고정** — 모든 시간값에 `KST_OFFSET` 을 더한다(LWC v4 는 UTC 라벨). 매매마커=orders(long=B arrowUp, short=S arrowDown, close=C, liquidation=L). 평단선=심볼 포지션 가중평균 `createPriceLine`. **바이낸스는 1년봉 미지원 → 최대 1개월봉**.

## 4. 모의 체결 로직 (서버 = `functions/api/order.ts`)

- **⚠⚠ 돈이 움직이는 쓰기 규칙(2026-10-01 감사 — 동시 요청으로 돈이 생기던 구멍들)**: 폴링·cron·두 번째 탭·연타가 같은 행을 **동시에** 만진다. ① 조건부 문장(잔고 가드·CAS 선점) **바로 뒤에 `guardStmt(env, n)`** 을 두고 나머지 쓰기와 **한 batch**(`guardedBatch`/`claimThenSettle`) — 직전 문장이 n 행이 아니면 일부러 SQL 오류(`malformed JSON`)를 내 **batch 전체를 롤백**한다(운영·로컬 D1 확인, `changes()` 는 같은 batch 의 직전 문장 값). "단독으로 먼저 차감 → 나머지 batch" 는 금지(두 번째가 쿼리 한도로 던지면 차감만 남고, 되돌리기도 같은 한도에 걸린다). ⚠ 가드와 그 조건부 문장 사이에 다른 쓰기를 끼우지 말 것. ② 줄이기·지우기는 **읽은 값 그대로일 때만**(포지션 `size`·`margin`, 대기 주문 `size`·`margin`·`limit_price` CAS — `positionClaimStmt`/`pendingClaimStmt`), 늘리기는 **SQL 상대값**(`positionAddStmts` — 같은 방향 가장 오래된 행에 합치고 없을 때만 INSERT). 읽어 둔 값을 절대값으로 써 넣지 말 것. ③ 조건부 주문은 체결 기록 자체가 선점(`conditionalFillStmts`)이고 체결 batch 에 같이 실린다. ④ 리필은 잔고·횟수·날짜 CAS, 취소 환불은 지워지는 행의 margin 을 같은 batch 에서 읽는다. 회귀 검증 = 로컬 `wrangler pages dev` 에 같은 요청 12개 동시(청산·진입·지정가·취소·수정·리필·조건부·강제청산·TP 순환) — 수정 전 코드는 7/25 실패, 수정 후 25/25(docs/HISTORY.md).
- **⚠⚠ 시장가 = 호가창에 있는 물량만(2026-10-02, 가상·실제 공통)** — 호가를 앞에서부터 먹다가 **끝나면 거기서 멈춘다**: 진입은 남은 수량을 버리고(IOC), 청산은 남은 수량을 포지션에 그대로 둔다. 가상 코인 = 봇 사다리(`spot.ts matchMarketOxOrder`/`closePositionAgainstBook`), 실제 코인 = **서버가 받은 거래소 호가창**(`_shared.fetchBook` → `walkBook`: USDT = OKX 400단계(BTC 한쪽 ~75개·$6M, 2026-10-02 실측), OKX 가 실패하면 Coinbase 최우선 1단계만(전체 호가는 BTC 가 1MB 라 CPU 10ms 를 파싱에 태운다), 원화 = 빗썸 30단계(`hedgedJson`)). 예전엔 가상은 사다리 너머를 봇이 합성 유동성으로(`synthMaker` 24스텝·최대 3%), 실제는 시세 한 값에 수량 무제한으로 받아 줘서 **1e20 개도 즉시 전량 체결**됐다(제보). 적용: 시장가 진입·청산, SL/TP(스탑-마켓), 조건부(시장가 진입). **호가창을 못 받으면 체결하지 않는다**(물량을 모르는데 무한으로 치지 않는다 — 주문은 "호가를 받지 못했습니다", 트리거는 다음 평가로). mark(`fetchPrice`)는 SL/TP 검증·증거금 안내·화면 시세에만 쓰고 **체결가·수량은 호가창에서** 나온다. 못 채운 몫은 응답 `notice`(에러가 아님 — 체결된 만큼은 반영됐다)로 알린다. ⚠ 합성 흡수·무제한 mark 정산을 되살리지 말 것. ⚠ 실제 코인은 거래소 호가를 우리가 소비하지 못하므로 다음 주문은 같은 깊이를 다시 먹는다(제한되는 건 **한 주문의 양**) — 가상 코인은 먹은 사다리가 다음 틱까지 비어 있다. ⚠ 이 규칙 밖: 실제 코인 **지정가**(mark 가 크로스하면 지정가에 전량, 아래)·강제청산(mark 정산).
- **진입(open)**: 서버가 호가창을 walking(위) → 증거금 `Σ(체결가×수량)/leverage`(+수수료)를 잔고에서 **조건부 UPDATE**(크로스 가드) + 가드로 포지션·주문과 **한 batch** 에서 차감(위 규칙), 부족하면 거부(실제 코인: 호가 물량으로 자른 수량을 mark 로 따져 모자라면 "최대 약 N 개", mark 로는 되는데 슬리피지만큼 모자라면 감당되는 만큼만 — 슬라이더 100% 가 슬리피지로 통째 거부되지 않게). `fetchPrice` 는 `isVirtualSymbol(symbol)` 이면 OKX/Coinbase 대신 봇 내부가격(`spot_bot_state.ref_price`) — **OX 도 이 코드 그대로 거래되고 체결가 소스만 다르다.**
  **⚠⚠ 원웨이 모드(2026-11-02) — 한 심볼엔 한 방향 포지션만.** 예전엔 롱을 들고 숏을 누르면 숏이 따로 열렸다(헷지). 지금은 **모든 진입 체결**(시장가·지정가·조건부 × 가상·실제 = `planRealEntry`(order.ts open·실제 조건부) / `settleLimitOpen` / `matchMarketOxOrder`(가상 시장가·조건부) / `matchLimitPendingAgainstBook`)이 **반대 포지션을 먼저 줄이고**(walking 의 앞부분, 증거금 불필요 — 환급, 청산과 같은 `positionClaimStmt` + 가드, 주문내역 kind='close'), 다 닫은 뒤 남는 수량만 연다. 증거금 판정·감당 클램프는 **여는 몫에만** — 여는 몫의 가용 = 지금 가용 + 돌려받는 증거금 + (실현손익 − 그 몫의 mark 미실현) − 청산 수수료(여유는 각 항 크기에 비례, 큰 값이 상쇄될 때 가드가 부동소수로 실패하지 않게). 지정가에 잠가 둔 증거금 중 줄인 몫은 전액 환급. ⚠ `positionAddStmts` 끝의 **원웨이 가드**(반대 포지션이 남아 있으면 batch 전체 롤백)가 경합을 막는다 — 무포지션에서 롱·숏을 정확히 동시에 보내면 둘 다 "반대 없음"으로 읽고 각자 열었다(로컬 재현, 가드 후 0건). **새 진입 경로는 반드시 이 넷팅을 거칠 것**(`heldPositions`/`splitHeld`/`netCutOf`). 원웨이 이전에 롱·숏을 함께 연 계정도 그대로 돈다(반대쪽부터 줄이고 남는 건 같은 쪽에 합침). 응답 `notice` = `entryNotice`("보유 롱 N 개를 청산하고 숏 M 개를 열었습니다").
  **⚠ 지정가 배치(`order.ts placeLimitLegs`, 단일·분할 공통)**: 반대 포지션을 덮는 몫(= 포지션 − 이미 걸린 지정가 청산)은 **reduce-only 줄(증거금 0)**, 넘치는 몫만 증거금 잠금 진입 줄 — 증거금을 다 쓴 롱도 숏 지정가로 정리할 수 있다. 덮는 몫은 **먼저 체결될 다리부터**(매수 = 높은 가격, 매도 = 낮은 가격), 같은 가격에선 청산 줄을 먼저 INSERT 하고 평가(`runTriggers`·`sweepRestingOxPendings`)도 **reduce-only 먼저** — 진입 줄이 먼저 체결되면 포지션을 줄여 청산 줄이 고아가 되고 뒤집기가 평탄으로 끝난다. ⚠ **가상 코인은 크로스되는 다리(가장 먼저 체결될 하나)를 즉시 체결(IOC)** 하고 나머지만 대기 — 대기로 먼저 넣으면 다음 봇 틱에 "유저 지정가 = 벽"(§ pickWalls)이 기준가를 그 지정가까지 밀어 시장가보다 훨씬 불리한 **자기 지정가**에 흡수 체결됐다(1.57 시장에 1.644 매수 → 1.644, 로컬 재현). 즉시 체결은 `matchMarketOxOrder(…, limitPrice)`(가격 상한만 둔 시장가 — 넷팅·크로스 판정 동일), 한 요청에 하나(쿼리 ~25). 그래서 가상 코인 지정가 액션의 트리거 평가는 체결 몫 0(강제청산만). 분할 지정가 = `limitRange`(유저는 **시작가·끝가·총 수량만** — 2026-11-02 요청. **분할 수는 서버가 자동**(`autoRangeCount`): 다리 간격 ≥ max(호가 단위, 가격의 0.1%) → `범위 ÷ 간격 + 1`건, 상한 = 남은 대기 주문 자리(20 − 걸린 주문 − 그 코인에 포지션이 있으면 1 — 반대 포지션을 덮는 다리가 청산 줄 + 진입 줄로 쪼개질 수 있어서. ⚠ 방향과 무관하게 "포지션이 있으면"인 건 주문 패널 미리보기가 롱/숏을 모른 채 같은 식으로 건수를 보여주기 때문 — 둘을 맞출 것). 양 끝 포함 등간격·총 수량 균등, 다리 가격은 호가 단위로(가상 = roundVirtual, 실제 = 클라가 보낸 `tickDp` 소수 자릿수 — 돈과 무관한 값), 반올림으로 같은 가격이면 병합, SL/TP 는 모든 다리에(양 끝 가격으로 검증). 다중행 INSERT 8줄/문장.
  **⚠ 같은 심볼·같은 방향 물타기 = 포지션 병합**(원웨이 모드): 새 행을 만들지 않고 그 포지션에 합쳐 평단가 재계산. 레버리지는 **최초 진입 값으로 고정**(한 포지션에 레버리지가 섞이면 증거금 계산 불가) — 클라 값은 기존 포지션이 있으면 무시하고 `existing.leverage`(읽는 건 레버리지뿐, 합치기는 `positionAddStmts` 가 SQL 로). 지정가·조건부·OX 체결 전부 같은 헬퍼.
- **미실현 PnL** `(mark-entry)*size*dir` — 저장 안 하고 랭킹/표시에서 계산.
- **마진 모드 = 크로스 고정**: 전 포지션이 계좌 전체(여유잔고+전 증거금)를 공유 담보로 쓰고, 강제청산은 **평가자산 ≤ 0 일 때 전 포지션 동시**로만. 아이솔레이티드 옵션 없음(OrderPanel 레버리지 뱃지·PositionsPanel 뱃지에 "크로스" 명시).
- **⚠ 크로스 가용 증거금 = 여유잔고 + 전 포지션 미실현손익**(`_shared.unrealizedTotal`, = 평가자산 − 사용중 증거금): 신규 주문(open/limitOpen)은 보유 포지션의 미실현이익까지 담보로 쓴다(여유 현금만 보면 이익 중 포지션이 새 주문에 안 잡혀 사실상 아이솔레이티드). 그래서 `users.balance` 는 **음수까지 허용**되고 가드는 `balance − margin >= −uPnL`(⟺ `가용 >= margin`) 원자 UPDATE. ⚠ 그 지갑에 시세를 못 받은 포지션이 하나라도 있으면 `unrealizedTotal` 이 **NaN** — 새 위험을 받지 않는다(`NO_MARK_MSG`). 클라(OrderPanel 슬라이더·"가용(크로스)")도 서버 `markPrices` 로 같은 식. OX 시장가도 `matchMarketOxOrder(…, floorPnL)`.
- **⚠ 평가자산(equity) = 여유잔고 + 대기 지정가(진입)에 잠긴 증거금 + Σ(잠긴 증거금 + 미실현손익)** — 대기 주문 증거금도 순자산이다(2026-10-01, 빼면 지정가를 걸어 둔 것만으로 파산 판정·환불 없는 취소·"지정가에 묶고 리필" 구멍). 클라는 서버가 내려주는 실제 `margin`(포지션·대기 주문)을 쓴다(`useEquity positionMargin/lockedMargin`). 증거금은 진입 때 잔고에서 빠지지만 청산 때 `balance += margin + pnl` 로 돌아오는 **순자산의 일부**다. 강제청산(`_trading.ts liquidateIfBankrupt`)·리필(`refill.ts`)·랭킹(`leaderboard.ts`)·클라 표시(Header/PositionsPanel/Chart 청산가, `useEquity`)가 전부 이 식(증거금 항을 빠뜨리면 슬라이더 100% 진입이 즉시 강제청산되고 랭킹 자산이 증거금만큼 깎여 보인다).
- **청산(close)**: 실제 코인(USDT 38·원화 19)은 호가창 walking(위, 롱 청산 = 매수호가에 판다) → 가중평균 청산가로 `pnl` → 잔고에 `margin+pnl` 반환, 포지션 DELETE, close 주문 기록(pnl 포함, 전부 batch). `size` 지정 시 **부분 청산**(증거금·수량을 비율만큼 축소), 생략/전량이면 DELETE. 호가가 모자라면 그만큼만 청산되고 나머지는 포지션에 남는다(`notice`).
  - **⚠ OX 시장가 매칭 = 스냅샷 기반**: 봇 호가를 **1회 읽어 메모리에서 walking**(사다리가 끝나면 거기서 멈춘다 — 위) → 결과를 **단일 batch** 로. 왕복이 주문 크기와 무관하게 상수(수 read + charge + batch 1회), claim 경합 스핀 없음(소비한 실호가는 best-effort UPDATE — 리쿼트가 이미 지웠어도 봇은 무한 유동성이라 체결 성립). 지정가(reduce-only 청산·marketable limitOpen)도 크로스 호가가 없으면 잔량 대기. ⚠ 청크마다 D1 을 왕복하던 예전 방식(대량 주문이 느리고·조금씩·급락·멈춤)으로 돌아가지 말 것.
  - **⚠⚠ 유저 체결은 "한 줄"이 아니라 walking 한 가격대별로 여러 줄**(`splitPrints`/`userTapeStmt`): 같은 가격은 한 줄(사다리 한 단계 = 한 체결), 줄 수는 `USER_PRINT_MAX`(20)로 묶되 **인덱스를 정확히 max 칸으로 균등 분할**한다(`per=ceil(n/max)` 로 크기를 먼저 정하면 줄 수가 `ceil(n/per)` 로 떨어져 상한의 절반쯤만 나온다), 연속 구간은 가중평균가로 순서 유지. 시각은 1ms 씩 벌려 마지막이 정확히 `now`(같은 ms 면 정렬 불안정 + 클라 `dripTrades` 가 시각으로 새 체결을 식별해 한 건만 흘린다). 적용: 시장가 진입/청산·지정가 체결·SL/TP(스탑-마켓). `recordVirtualFill`(강제청산의 mark 정산)은 1건 그대로.
    **⚠⚠ 유저 프린트도 봇 테이프(`tape_json`)에 얹는다(2026-10-17)** — 다섯 번째 칸 1(`[가격,수량,방향,시각,1]`)로 표시하고 체결 batch 안의 **UPDATE 한 문장**(`TAPE_APPEND_SQL`)으로 끝에 이어 붙인다 → 줄 수와 무관하게 **1행·1쿼리**. 예전엔 줄마다 `spot_trades` 행이라 INSERT 3 + 6시간 뒤 보존기간 DELETE 3 = **줄당 6행**(큰 시장가 한 방 ~120행, 지난 한 달 쓰기의 ~40%)이었다. ⚠ 예전에 테이프를 피했던 이유("봇이 매 틱 덮어써 유저 체결이 사라진다")는 **봇 커밋 가드에 테이프 길이**(`BotCommitGuard.tapeLen`)를 넣어 막았다 — 유저 체결이 붙은 뒤의 봇 커밋은 진다. 체결 목록은 꼬리 50건 + 그보다 앞에 묻힌 최근 3분의 유저 체결(최대 30, `displayTape` — 문자열에서 `,1]` 항목만 건진다)이라 봇 flurry 에 내 줄이 잘리지 않는다. 앞부분 잘라내기는 다음 봇 커밋(`appendTape`, TAPE_MAX 700)이 하고, 봇이 멈춰 테이프가 12만 자를 넘으면 새 체결로만 다시 시작한다. **`spot_trades` 테이블엔 이제 아무도 쓰지 않는다**(남은 옛 행은 보존기간 DELETE 가 치우고, 읽는 곳은 상태 행이 없을 때의 기준가 폴백뿐).
  - **⚠⚠ 유저 체결이 가격을 옮기는 폭 = 평균 체결가까지, 단 두 상한 안에서**(2027-01-01, `spot.ts userImpact` 한 함수): ① **수량 × 5e-7**(1만 개 = 0.5%) ② 그 계정의 순보유 전체로 본 로그 상한 `0.15% × ln(1+보유/100)` 의 **증가분**(나눠 사도 합친 크기만큼만). 걸려 있다 봇에게 먹힌 지정가·강제청산·상폐 예약 코인은 **안 옮긴다**. 예전 규칙(수량과 무관하게 평균 체결가로)은 0.001개 주문으로도 가격을 밀었고, 연타 뒤 한 번에 닫으면 이익이 남았다. 평균 체결가를 넘는 몫은 꼬리로만 남는다(테이프·캔들 종가 = 실제 마지막 체결가) — 기준가를 꼭대기에 두면 자기가 밀어 올린 가격에 되파는 순환이 이익이 된다. 상수의 이유·남은 구멍(계정 둘)은 docs/VIRTUAL_COIN.md, 바꿨으면 `npm run sim:impact`.
  - **⚠ 시작 손실 제한(가상 코인 시장가 진입)** — 평균 체결가와 새 기준가가 벌어지면 포지션은 그만큼 손실로 시작한다. 그 손실이 (증거금의 절반 + 남는 돈)을 넘지 않는 수량까지만 연다(`matchMarketOxOrder` 의 `tooDeep`, 못 연 몫은 "증거금 한도까지" `notice`). 없으면 250배로 얇은 호가를 쓸자마자 강제청산된다. 걸어 둔 지정가는 해당 없다.
  - **⚠⚠ 가상 코인 SL/TP = 스탑-마켓**(발동하면 `marketCloseOxPosition` 으로 호가창을 따라 청산, 2026-10-01). 예전엔 SL/TP 가격에 **전량을 무한 유동성으로** 정산하고 기준가를 그 가격으로 옮겨서, 큰 매수로 가격을 TP 까지 밀고 그 TP 에 전량을 충격 없이 되파는 순환이 매번 +20~35% 였다(q1 계정 1.65e55 의 원인 — 로컬 재현). 체결가를 유저가 고른 가격에 고정하는 경로를 새로 만들지 말 것. ⚠ 호가보다 큰 포지션은 SL/TP 가 걸려도 **호가만큼씩** 나눠 청산된다(남은 수량은 SL/TP 를 단 채 다음 평가에서 이어서). 청산으로 증거금보다 큰 손실이 실현돼 잔고가 음수로 끝날 수 있다 — 리필이 탕감한다(아래).
  - **⚠ 유저 체결이 적정가(anchor)를 끌어당긴다(`ANCHOR_TRADE_PULL`=0.5)**: `matchMarketOxOrder`/`closePositionAgainstBook` 이 체결 후 `anchor += 기준가가 옮겨 간 폭 × 0.5`(반올림 전 폭). (2026-10-28 부터 가격엔 되돌림이 없어 anchor 는 군중 심리(과열 판정)에만 쓰인다 — 시장충격은 기준가·공정가에 그대로 남는다, `USER_IMPACT_SQL`). 봇↔봇 합성체결·봇 전용 sim 에는 적용 안 함.
  - **⚠ 시장가 진입은 목표 수량을 감당 가능한 만큼 먼저 클램프**: `affordableUnits = (balance + floorPnL) × 0.999 / (est/lev + est×feeRate)` 로 줄인 뒤 walking(안 하면 부풀린 평단→즉시 강제청산). ⚠ 메모리 정산 시 감당분은 `avail×(1−1e-6)`(budget)로 잘라야 한다 — 정확히 avail 이면 charge 의 원자 가드가 부동소수로 실패해 체결이 통째로 0. 청산(`closePositionAgainstBook`)은 환급이라 클램프 없음.
  - **⚠ OX 시장가 청산 = 봇 호가창 walking**(`spot.ts closePositionAgainstBook`, 진입과 대칭): 있는 물량만 실제 호가 가격에, 부족하면 **그만큼만 부분 청산하고 나머지는 포지션에 남긴다**(호가가 없으면 "청산할 수 있는 호가 물량이 없습니다"). PnL·환급은 가중평균 체결가 기준. `order.ts close` 가 OX 면 `marketCloseOxPosition`. ⚠ 호가창을 무시하고 `fetchPrice` 한 값에 전량 정산하던 예전 방식 금지.
- **⚠ 미체결 주문 수정(editLimit)**: 지정가·수량을 취소 없이 수정. 진입 지정가는 새 증거금 델타만큼 잔고 조정 — 주문 CAS(읽은 size·margin·limit_price) + 가드 + 추가 잠금(크로스 가드 `balance − delta >= −uPnL`) + 가드를 **한 batch** 로(위 돈 쓰기 규칙). **⚠⚠ D1 batch 는 조건부 UPDATE 가 0행이어도 실패로 안 본다** — 가드 없이 한 batch 에 넣으면 "증거금 없이 주문만 커지는/포지션만 생기는" 상태가 된다(던전 §8 도 같은 함정). 실패하면 주문을 다시 읽어 "바뀜(409)"과 "증거금 부족"을 가린다. reduce-only 는 증거금이 없어 값만 갱신. OX 는 수정 후 즉시 재매칭. UI: `PositionsPanel` 미체결 탭 "수정" + 차트 주문선 옆 취소(X).
- **⚠ 지정가 청산(limitClose, reduce-only)**: `pending_orders.reduce_only=1`, **증거금은 안 잠근다(margin=0)**, side 는 포지션 반대(롱 청산=`short`). 체결 시 새 포지션을 열지 않고 대상 포지션(반대 side)을 그 수량만큼 줄인다. **OX** 는 제출 즉시 + 재호가 sweep + `checkTriggers` 가 `matchReduceOnlyOxPending`(`closePositionAgainstBook` 을 limitPrice 로 walking)으로 매칭, **실제 코인**은 `_trading.ts settleReduceOnlyClose` 가 mark 크로스(매도청산 `mark>=limit`/매수청산 `mark<=limit`) 시 지정가에 정산. 대상 포지션이 없으면 고아 pending 자동 삭제. `cancelLimit` 환불 0. **⚠ 청산 예약 수량 ≤ 보유 − 이미 걸어둔 reduce-only 합**(원웨이라 symbol+closeSide 의 reduce_only 는 전부 이 포지션 대상; `limitClose`·`editLimit` 둘 다 검증. 클라 placeholder 도 "청산 가능"=보유−예약, 지정가 청산 시 비우면 그 값을 보낸다). **⚠ SL/TP 루프는 스냅샷으로 걸렸는지 먼저 보고, 걸린 것만 최신 상태로 다시 읽어** CAS 로 청산한다(같은 폴링의 reduce-only 청산이 줄인 포지션을 이중 청산하지 않게 + 안 걸린 포지션 때문에 쿼리를 쓰지 않게).
- **입력 검증**: 심볼 **화이트리스트**(`_shared USDT_SYMBOLS`·`KRW_SYMBOLS`·가상 — 형식만 보던 시절엔 없는 심볼로 조건부를 걸어 cron 의 외부 요청·쿼리를 다 태울 수 있었다. **심볼 추가 = src/symbols.ts 와 두 곳**)·대기 지정가/조건부 **각 20개 상한**(`order.ts MAX_OPEN_ORDERS`)·side∈long/short·레버리지 1~250(⚠ 서버 `order.ts` 4곳과 클라 `OrderPanel.MAX_LEVERAGE` 가 **같은 값**이어야 한다)·`badSize(size)`(=`size>0 && isFinite` — **상한은 여기서 안 본다**).
  - **⚠⚠ 수량 상한 초과는 "거부"가 아니라 "클램프"(`_shared.clampOrderSize`, 캡 `1e250`)** — 상한은 부동소수 폭주만 막는 안전장치고 실제 한도는 `증거금+수수료 <= 가용` 가드다. 캡을 숫자로 거부하면 유저가 자릿수를 더 넣는 순간 같은 버그가 재발한다(1e6→1e15→1e30 으로 세 번 터졌다 — "수량 오류"라 주문 자체가 안 되는 것처럼 보였다). 파싱 지점(`open`/`limitOpen`/`editLimit`/`conditionalOpen`/`editConditional`) 전부 `clampOrderSize` 를 거치고, 그 뒤는 호가 물량(시장가는 있는 만큼만, 위)과 증거금 가드가 판정: 실제 코인은 `noMarginMsg`("증거금이 부족합니다 (최대 약 N 개)", 식은 클라 슬라이더와 동일), OX/EW 는 감당 가능 수량으로 클램프해 부분 체결. `1e999`(Infinity)도 `> MAX` 로 흡수, `NaN`/0/음수만 "수량 오류". ⚠⚠ 캡은 "정상 거래로 닿지 않을 값"이 아니라 **double 이 버티는 값**으로 잡는다 — 잔고는 250배 레버리지로 기하급수로 불어나 1e60 에도 닿았다(2026-11-28, q1 잔고 2.9e61 → 아무리 넣어도 1.00e+60 으로 잘림). 1e250 × 가격 상한 1e12 = 명목·한 번의 손익 ≤ 1e262 라 잔고는 거래마다 많아야 그만큼 **더해질** 뿐(1.8e308 까지 1e46 번) — 캡이 곧 잔고의 Infinity 방지 장치라 더 올리지 말 것. 1e250 을 넘는 입력은 잘리고, 잔고로 감당 못 하는 지정가는 "증거금이 부족합니다 (최대 약 N 개)". ⚠ 새 주문 경로에서 `Number(body.size)` 를 그냥 쓰지 말 것(1e300 이 명목금액 곱셈에서 Infinity→NaN 이 되어 잔고 오염). 청산 수량(`close`/`limitClose`)은 상한이 보유·청산 가능 수량이라 "보유 수량보다 많습니다" 그대로.
  - **⚠ 잔여/전량 판정 오차 = `_shared.sizeEps(size)=max(1e-9, size*1e-12)`** — double 유효자리가 ~16자리라 1e15 개를 여러 청크로 체결하면 합산 오차가 0.1~1 이고, 고정 1e-9 로 비교하면 그 먼지가 "미체결 잔량"으로 남아 전량 청산해도 포지션이 안 지워진다. 적용: `spot.ts` 청산 `fullyClosed`·pending 소진, `_trading.ts` reduce-only `fullyClosed`·조건부 잔량, `order.ts` 보유수량/부분청산/청산가능 검증. **전량이면 증거금은 비율이 아니라 잠긴 전액(`pos.margin`) 환급**(반올림 손실이 잔고에 남지 않게).
- **⚠ 진입 지연 감소**: 실제 코인 `open` 은 `checkTriggers`(보유 심볼 시세)·`fetchPrice(symbol)`(mark)·`fetchBook(symbol)`(호가창)을 `Promise.all` **병렬**(셋 다 끝난 뒤 잔고/포지션을 읽으므로 원자성 안전). 시세 소스 fetch 는 `timedFetch`(2.5s AbortController)로 느린 소스를 즉시 다음 폴백으로.
- **지정가(limitOpen)**: `pending_orders` 에 `limit_price` 기준 증거금 즉시 잠금(조건부 UPDATE). 실제 코인은 `checkTriggers` 가 mark 크로스 시 `limit_price` 그대로 체결(델타 정산 없음). **OX 는 봇 호가창을 walking 매칭**(`spot.ts matchLimitPendingAgainstBook`, 있는 물량만 실제 호가 가격에·잔량 대기). `cancelLimit` 은 잔량분 증거금 환불.
- **SL/TP(setSlTp)**: `positions.stop_loss`/`take_profit` 포지션당 각 1개, **지금 가격** 기준 검증(`validSlTp()`: 롱 `stopLoss < 현재가 < takeProfit`, 숏 반대 — 진입가 기준이던 시절엔 손실 중인 롱에 진입가 바로 아래 손절을 걸어 손실을 지울 수 있었다). 발동하면 **스탑-마켓**(가상·실제 공통 — 실제 코인은 2026-10-02 부터): 호가창을 먹으며 청산하고, 모자라면 남은 수량은 SL/TP 를 단 채 다음 평가에서 이어서(위). 예전 실제 코인은 TP = TP 가격·SL = SL 과 현재가 중 불리한 쪽에 **수량 무제한**으로 정산했다.
- **⚠ 조건부(스탑) 주문(conditionalOpen/cancelConditional)**: 지정가와 별개 타입. `conditional_orders`(`trigger_price`+`trigger_dir` 'above'/'below'+side+size+leverage), **증거금은 미리 안 잠근다**(스탑 관행). `settleConditionalOrder`(`_trading.ts`) 가 매 평가에서 above=`mark>=trigger`/below=`mark<=trigger` 면 **그 자리에서 시장가로 남은 수량만큼 진입**: OX 는 `matchMarketOxOrder`(있는 물량만, 잔량은 조건 유지), 실제 코인은 거래소 호가창을 walking 해 **호가 물량과 가용 증거금(크로스) 안에서만** 체결하고 못 채운 잔량은 조건을 살려둔다(부분 체결마다 `size` 차감, 0 이면 삭제 = "다 안 채워지면 계속 살아있음"). ⚠ 잔고 가드·이 주문의 체결 기록(선점, `conditionalFillStmts`)·포지션·원장이 **한 guarded batch**(OX 는 `matchMarketOxOrder` 의 `extra` 로 같은 batch 에) — 동시 평가가 같은 주문을 두 번 체결하지 않는다. 물타기는 기존 레버리지 고정·평단 재계산. SL/TP 미지원(진입만). INSERT 직후 `checkTriggers` 1회로 **이미 트리거된 스탑은 즉시 체결**. 취소 환불 0. UI: `OrderPanel` 세 번째 탭 "조건부"(이상/이하 토글+트리거가) + `PositionsPanel` "조건부" 탭.
- **⚠ 무한(반복) 조건부(`repeating=1`)**: 체결돼도 주문이 남는다. `size` 는 **1회 실행 수량(차감 안 함)**, 체결 후 `fill_count+1`·`last_fill_at`. `repeat_mode` 두 가지:
  - **`continuous`(기본)** — 조건이 참인 **동안 계속**(체결 후 `armed=1` 유지 → 다음 폴링에서 또 진입, DCA 용도). **⚠⚠ 재실행 간격 하한 5초**(`_shared.ts MIN_CONTINUOUS_COOLDOWN_MS`) — `cooldown_ms=0`(≈1초)이면 주문 하나가 하루 8.6만 체결 × ~18행 = 월 4,650만 행으로 D1 포함분을 혼자 먹는다(실제 7월 $47 청구의 원인 중 하나, §6). 5초면 월 930만 행. **⚠ 판정은 저장값이 아니라 `effectiveCooldownMs(c.cooldown_ms)`** (하한 도입 전에 만들어진 `cooldown_ms=0` 행 방어) 이고 `order.ts` 는 저장값도 하한으로 올린다(UI 표시와 실제 동작 일치). **⚠ 스스로 멈추지 않는다** — 브레이크는 `cooldown_ms`(≥5초)와 `max_fills` 뿐이고, 트리거가 현재가에서 아주 멀면(OX 1.0 에 "1.8 이하 매수") 조건이 영구 참이라 잔고가 바닥날 때까지 진입한다(선택된 동작, UI 경고 문구). **이 사이트에서 유일하게 스스로 무한히 D1 쓰기를 만드는 유저 경로**라 `settleConditionalOrder` 는 체결 전 `autoWritesBlocked(env)`(§6 `_budget.ts`)를 확인하고 예산 초과면 조용히 물러난다(1회성은 막지 않는다 — 걸어둔 스탑이 안 걸리는 게 더 큰 사고).
  - **`rearm`** — 한 번 실행되면 `armed=0`, 가격이 **트리거 반대편**(`rearm_price`, 미설정이면 `trigger_price`)으로 돌아왔을 때만(below `mark >= rearm`/above `mark <= rearm`) `armed=1`("내려갈 때마다 한 번씩"). 재무장 대기 중엔 **재무장 판정만 하고 즉시 return**(그 폴링엔 절대 체결 없음). `rearm_price` 는 방향 검증(below 는 `rearm >= trigger`, above 는 `rearm <= trigger`).
  - `max_fills`(1~100,000, NULL=무제한) 도달 시 그 체결 batch 에서 삭제. 체결 후 행 처리는 OX/실제 양쪽이 `conditionalFillStmts()` 하나를 공유(1회성=읽은 size CAS 로 차감/삭제, 무한=횟수 상대값 +1, continuous 는 쿨다운 게이트·rearm armed 1→0 이 곧 선점, 상한 도달 삭제). 0 체결이면 아무것도 안 바뀌고 다음 평가 재시도.
  - **⚠ `useTriggerPoll` 은 항상 2.5초**(하한 5초를 충분히 따라잡아 옛 1초 적응형은 폐기 — 더 당기려면 §6 예산 먼저). **⚠ 반복은 앱을 닫아둬도 계속된다**(cron `sweepTriggers`, 접속 중 ~2.5초 / 미접속 1분 주기) — `cooldown_ms`/`max_fills` 를 안 걸면 **자는 동안에도 잔고가 나간다**.
  - **⚠ 신규 컬럼은 마이그레이션 전 DB 에서 `undefined`** — 읽기는 전부 `?? 기본값`(`repeatModeOf()` 포함)으로 방어하지만 `conditionalOpen` 의 INSERT 는 실패하므로 **코드 배포 전에 ALTER 먼저**(§5).
  - UI: `OrderPanel` 조건부 탭 "무한 반복" 체크(반복 방식 토글 + continuous 는 간격(초) / rearm 은 재무장 가격 + 최대 실행 횟수 + 모드별 위험 설명), `PositionsPanel` 조건부 탭 "반복" 컬럼(`계속 ∞`/`되돌아올 때 ∞`, 횟수·간격·무장 상태), `Chart` 주문선 `조건부∞`(재무장 대기면 재무장 가격에 흐린 점선을 하나 더).
- **⚠ 조건부 주문 수정(`editConditional`)**: 트리거가·수량·조건·레버리지 + 반복 설정을 취소 없이 변경. **`editLimit` 과 달리 잔고 정산이 전혀 없다**(증거금을 안 잠그므로 UPDATE 한 방, 순서 함정 없음). 안 보낸 필드는 유지, `null`/`''` 는 해제(`parseRepeatOpts(body, …, prev)` 가 `undefined`=유지 / `null`=해제 구분). 검증은 `conditionalOpen` 과 공유, `max_fills` 는 **이미 실행한 횟수보다 커야** 한다(작으면 저장 즉시 사라진다). 수정 후 **`armed=1` 로 되살리고** `checkTriggers` 1회(재무장 대기 중 고쳤는데 계속 잠들어 있으면 "수정했는데 안 걸린다"). UI: `PositionsPanel` 조건부 탭 "수정"(인라인 편집).
- **강제청산(계좌 파산)**: `checkTriggers` 맨 앞에서 평가자산 < 0 이면 **전 포지션 강제청산 + 미체결 지정가 전부 취소 + 잔고 0 리셋**, 각 포지션은 `kind='liquidation'` 주문(청산가=그 시점 서버 시세). ⚠ 판정에 쓴 포지션(수량·증거금)·잔고가 **그대로일 때만**(가드 batch 하나, 문장 수는 포지션 수와 무관 — 포지션 30개/문장·주문 기록 9행/문장) — 그 사이 무엇이 바뀌었으면 통째로 되돌려지고 다음 평가가 다시 판정한다. 심볼 가격을 하나라도 못 받은 라운드는 건너뜀(불완전 데이터로 오청산 방지). 트리거되면 그 라운드의 지정가/SL·TP 평가는 스킵.
- **청산가 표시(추정치)**: `PositionsPanel`/`Chart` 가 클라에서 `entry - (balance + Σ전체margin + 다른 포지션들 미실현손익) / (size*dir)` — 강제청산 조건과 같은 식(증거금 항 포함)이지만 클라 추정(실제 판단은 서버 다음 폴링).
- **⚠ markPrices(청산가 즉시·일관 표시)**: `checkTriggers` 가 자기가 fetch 한 시세 맵을 반환 → `loadState(env,uid,marks)` 가 `markPrices` 로 응답에 싣고 → 클라 `useTradingStore.apply` 가 `useMarketStore.prices` 에 시드. 서버 강제청산과 **똑같은 시세**로 폴링을 기다리지 않고 즉시 계산(OX 미열람·진입 직후 포함 — 클라 폴링만으로는 OX 포지션 현재가가 안 들어와 전 포지션 청산가가 비었다). 가상 코인 `open`/`close` 는 체결 뒤의 기준가(`userImpact` 가 옮긴 값 — 평균 체결가가 아니다)를, 실제 코인은 mark(`fetchPrice`·트리거 평가 시세)를 marks 에 둔다 — 실제 코인 체결가는 호가를 먹은 평균이라 현재가가 아니다.
- **리필(`functions/api/refill.ts`)**: **평가자산 ≤ 0 일 때만 지급**(⚠ **포지션이 없으면 1 USDT 미만**이면 바닥 — `_shared.REFILL_DUST_USDT`, 2026-11-28: 원화 지갑의 0.015625원 먼지 때문에 "자산이 남아 있다"로 영영 거부돼 "리필이 초기화 안 된다"로 보였다. 포지션이 있으면 여전히 0 이하만 — 청산 직전 포지션에 리필금이 담보로 들어가지 않게) — 포지션이 있으면 서버가 시세 fetch 로 판정(하나라도 못 받으면 거부). ⚠ **트리거 평가를 먼저**(파산 포지션은 청산한 뒤 지급 — 리필이 청산됐어야 할 포지션의 담보가 되지 않게), 잔고·횟수·날짜 **CAS**(동시 클릭이 요청 수만큼 지급되던 구멍), **포지션 없는 지갑의 음수 잔고는 0 으로 탕감**(초대형 청산으로 깊은 음수가 되면 리필해도 계속 음수였다). `users.refill_count`/`refill_date`(KST) 로 **1일 최대 3회, 1회 +10,000 USDT**, 날짜가 바뀌면 `refill_date !== 오늘` 이라 카운트 0 취급(리셋 cron 불필요 — "폴링 시점에 계산" 패턴). `loadState` 가 `refillsLeft` 포함, `Header.tsx` 도 같은 식으로 버튼을 미리 비활성화. **⚠ 자산이 0 이면 팝업이 자동으로 뜬다(`RefillModal.tsx`)** — 헤더 구석 버튼만으로는 강제청산당한 사람에게 게임이 끝난 것처럼 보였다. 판정은 `useEquity` 하나만(헤더 버튼과 어긋나지 않게), 닫으면 **평가자산이 0 을 벗어날 때까지** 다시 안 뜬다(리필 성공 시 자동 초기화), 스토어 공용 `error` 는 **이 팝업에서 눌러본 뒤에만** 표시.
- **체결 체크 = 접속 폴링(빠른 경로) + cron sweep(접속 무관, 느린 경로)**: Pages Functions 는 정기 실행이 없어 `functions/_trading.ts checkTriggers(env,uid)` 를 `state.ts`(GET, `useTriggerPoll` 2.5초)와 `order.ts`(POST 액션 직후, 수동 조작과 레이스 방지)에서 호출해 **그 유저의 요청 시점에** 강제청산/지정가/SL·TP/조건부를 평가·체결한다(체결가 = 실제 코인 지정가는 그 가격 / SL·TP·조건부는 호가창 walking / 가상 코인은 전부 봇 호가창). 아무도 접속하지 않아도 `cron/` 워커(Pages 는 Cron 미지원이라 별도 배포, 같은 D1 바인딩)가 매 1분 `sweepTriggers(env)` 로 **포지션·미체결·조건부가 있는 전 유저**를 훑는다 — **주기만 다르고 기능 차이는 없다**. 배포·시크릿은 §5(⚠ cron 워커는 수동 재배포).
  - **⚠ 체결 몫(`_trading.ts FillBudget`, 2026-10-01)**: 한 요청이 트리거 체결에 쓰는 D1 쿼리 어림 — 가상 코인 체결 25·실제 코인 10(D1 ~8 + 호가창 fetch 1), 몫은 폴링 30 / 통합 폴링 25(방금 sweep 이 체결했으면 0) / 주문 액션 10(조건부 생성·수정은 30) / **cron 34 를 전 유저가 나눠**(유저당 기본 1). **걸린 SL/TP 몫을 먼저 떼어 두고** 남는 몫으로 지정가를 체결한다(SL/TP 는 "닿았다"가 다음 평가엔 사라질 수 있다). 넘치는 체결은 다음 평가로(조건은 남아 있다), 강제청산은 몫과 무관. cron 은 시작 유저가 분마다 돈다(굶는 유저 방지). 새 체결 경로를 넣으면 `spend()` 를 꼭 거칠 것.
  - 평가 본체는 `runTriggers(env,uid,pendings,positions,conditionals,prices)` 하나를 `checkTriggers`(1인분)와 `sweepTriggers`(전 유저)가 **공유** — 새 트리거 기능을 추가해도 자동으로 양쪽에서 돈다(sweep 이 강제청산만이던 시절엔 앱을 닫으면 조건부가 멈췼다 — 유저 요청이 유일한 클럭이었기 때문).
  - **⚠ 마켓메이커 틱은 코인마다 고정 12(= 5초 틱)**(`cron/index.ts` `MM_TICKS_PER_PAIR`, 2026-11-20). 틱은 순수 계산이고 커밋이 페어당 1회라 틱 수가 쿼리·쓰기를 안 늘린다 — 정하는 건 CPU 뿐이고 이 일은 DO 안이라 한도가 요청당 30초다. ⚠ 예전의 "총량 24 를 코인 수로 나눠 쓴다"는 cron(CPU 10ms) 안에서 돌던 시절의 제약이었다 — 나누면 4코인에서 틱이 10초, 6코인에서 15초(`DT_MAX_SEC`)가 되고 그 너머는 **시장이 벽시계보다 느리게 흐른다**(봇은 1초·5초 틱에서만 검증했다). 코인을 늘리면 DO CPU 가 그만큼 는다(2코인 × 12틱 = 콜드 5~11ms) — 추가 뒤 `wrangler tail` 의 durableObject `cpuTime` 확인. 봇 버스트와 트리거 평가는 **다른 DO 요청**이라(2026-11-20) 코인이 늘어도 트리거 평가의 몫(`CRON_FILL_Q` 40)은 그대로다.
  - **⚠ 유저가 보고 있으면 cron 은 물러난다**(`burstTicks`, `POLL_ACTIVE_MS`=20s, `BURST_MIN_TICKS`=4 — 판정은 버스트가 batch 로 미리 읽은 상태 행의 `last_run`): `/api/spot` 폴링이 이미 초당 재호가를 돌리는데 cron 이 12틱을 더 얹는 건 쓰기만 배로 나가는 중복. `last_run` 이 방금이면 폴링이 클럭이라 최소치만(cron 이 찍은 `last_run` 은 다음 실행 때 60초 전이라 안 섞인다). **⚠⚠ 이 판정은 라운드 루프 밖에서 실행당 한 번만** — 안에서 라운드마다 하면 직전 라운드의 자기 `last_run` 을 보고 "누가 폴링 중"이라 오판해 물러난다.
  - **⚠ 트리거는 "현재가 한 점"이 아니라 "지나온 가격 범위"로 판정**(`_trading.ts` `PriceRanges`/`rangeOfPath`): OX 가격은 봇 틱이 돌 때만 움직이고 cron 은 1분치 틱을 몰아 돌리므로, 끝난 뒤 한 점만 보면 그 사이 딥/스파이크를 놓친다. 버스트가 돌려준 경로의 **최저/최고**로 조건부(발동·재무장)·SL/TP·지정가 크로스를 한 번에 판정(거래소의 구간 고저 스탑 판정과 같고 점 샘플링보다 정확). **강제청산만은 현재가**(스쳐간 저가로 파산시키면 되돌릴 수 없다). ⚠ 예전의 "sweep 4라운드 반복"은 sweep 1회가 D1 ~18쿼리라 무료 한도(50)를 넘겼다 — 되돌리지 말 것.
  - **⚠ `MAX_SWEEP_USERS`(8)**: 한 invocation 이 훑는 유저 수 상한. 유저가 늘어도 쿼리 수가 늘지 않게 분 단위로 회전(접속 유저는 자기 폴링이 즉시 처리하므로 늦어지는 건 앱을 닫아둔 유저만).
  - 실제 코인 시세는 한 cron 안에서 재사용(`sweepTriggers(env, cachedPrices?)` → 반환 `prices` 를 다음 라운드에), OX 는 매 라운드 새로 읽는다(`spot_bot_state.ref_price` 가 라운드마다 실제로 바뀐다).
  - 체감 주기: 접속 중 폴링 2.5초 / 미접속 1분 1회. `continuous` 는 하한 5초라 접속 중 분당 최대 12회, 미접속 분당 1회. cron 1분이 Cloudflare 최소 — 더 촘촘히 하려면 §6 예산 먼저.
  - 한 유저의 평가가 예외로 터져도 나머지는 계속(try/catch + `console.error`). 로컬 검증: `cd cron && npx wrangler dev` → `curl .../cdn-cgi/handler/scheduled`(유저 요청 0회로 조건부 반복·cooldown·1회성 삭제·지정가·SL 체결까지 확인 가능).
- **⚠ 거래 수수료 + VIP 등급**: 모든 체결에 `수수료 = 명목금액(체결가×수량) × VIP 요율`.
  - **등급 = 누적 거래대금(`users.total_volume`)**, 증거금이 아니라 **명목금액(레버리지 포함)** 을 진입·청산 각각 누적. **등급은 컬럼으로 저장하지 않는다** — `_shared.ts vipOf(totalVolume)` 가 항상 파생(총거래량 하나가 진실원본).
  - **⚠⚠ 등급은 표가 아니라 공식이고 상한이 없다**(무한 레벨, `_shared.ts`):
    ```
    등급 t 진입 거래대금 = VIP_BASE_VOLUME(1만) × VIP_VOLUME_GROWTH(4)^(t-1)   (t>=1, VIP0=0)
    등급 t 수수료율      = max(VIP_MIN_RATE(1e-9), VIP_BASE_RATE(0.0003) × VIP_RATE_DECAY(0.79)^t)
    ```
    | 등급 | 누적 거래대금(USDT) | 요율 |
    | --- | --- | --- |
    | VIP0 | 0 | 0.03% |
    | VIP5 | 256만 | 0.00923% |
    | VIP10 | 26억 | 0.00284% |
    | VIP20 | 2.7경 | 0.000269% |
    | VIP54+ | 8.1e35 | 0.0000001%(하한) |
    근거: ①거래대금 **×4/등급** — 첫 등급 1만이라 초반 보상이 빠르고, 거래대금이 명목금액이라 고배율 유저는 한 판에 몇 등급씩 뛰므로 촘촘해야 레벨업이 자주 보인다. ②요율 **×0.79/등급** — 옛 13행 표(VIP0~12, 100배/단계)를 근사한 값이라 **등급 숫자만 촘촘해지고 실제 경제는 그대로**(5등급 ≈ 반토막). ③하한 0.0000001% — 0 이면 상위 등급 거래가 수수료 수익에 안 잡혀 랭킹 표시가 멈춘다.
    - ⚠ `format.ts fmtFeeRate`(소수 8자리)는 이 하한에 맞춰져 있다 — 하한을 내리면 같이 늘릴 것.
    - ⚠ 로그로 구한 등급은 기준선에 정확히 걸친 값에서 한 칸 어긋난다(지수가 k−1e-16) — `vipOf` 는 실제 기준선(`vipMinVolume`)과 대조해 양방향 보정.
    - ⚠ **등급표를 통째로 클라에 내려보낼 수 없다**(무한). `loadState` 는 `vipTierWindow(tier)`(현재 −2 ~ +6)만 보내고, 진행률용 현재 구간 하한은 **`vipFrom` 으로 따로**(클라가 표에서 `find` 하면 창을 벗어나는 순간 0 이 되어 진행률이 100% 로 굳는다), 곡선 파라미터 `vipCurve` 도 함께(모달 문구 하드코딩 금지). 응답: `vipTier/feeRate/vipNextAt/vipFrom/vipTiers/vipCurve/totalVolume/totalFees`.
    - ⚠ `VipBadge` 배색은 13단계라 **`STYLE_SPAN`(3)등급마다 한 칸**씩 올라가고 끝에서 고정(새 3등급 ≈ 옛 1등급).
  - **⚠ 진입은 증거금과 "함께" 차감**: 가드 `balance - (margin + fee) >= -uPnL` 하나로(따로 빼면 증거금은 통과하고 수수료만 실패하는 틈). 청산은 환급액에서 차감(`margin + pnl - fee`). 지정가는 주문 시점이 아니라 **체결 시점**에 뗀다.
  - **⚠ 강제청산은 수수료를 걷지 않는다** — 직후 잔고 0 리셋이라 걷을 수 없는 돈. 거래대금은 누적하고 `fee=0` 인 `kind='liquidation'` 원장 행을 남긴다.
  - **⚠ OX 호가창 walking 경로는 부기(카운터+원장)를 합계로 1번만**(청크마다 부르면 원장이 청크 수만큼 불어난다), 요율은 주문당 1회 확정(청크마다 읽으면 도중 등급 상승으로 요율이 갈린다). 감당 역산은 **1코인당 비용에 수수료 포함**(`price/leverage + price*rate`) — 빼먹으면 딱 가용만큼 사려다 가드에 걸린다.
  - **수익 원장 = `fee_ledger`**(체결 1건당 1행: user/symbol/kind/notional/rate/fee/created_at) — 심볼별·기간별·종류별 분해의 진실원본. **⚠ 거래소 수수료 수익 총액은 `users.total_fees` 를 SUM 한다**(`GET /api/leaderboard` 의 `revenue{total,fromUsers,fromBots,volume}`, 랭킹 모달 상단) — 원장은 봇 때문에 수백만 행이라 5초 폴링으로 스캔 불가. `feeAccrualStmts` 가 원장과 카운터를 같은 batch 에서 갱신하므로 둘은 항상 일치. 봇이 물량 대부분을 만들므로 유저분/봇분을 분리 표시.
  - **⚠ 클라 슬라이더도 수수료를 넣고 역산**: 서버 가드가 `증거금+수수료 <= 가용` 이므로 `명목가 = 가용 / (1/leverage + feeRate)`(250배에선 수수료가 증거금의 ~7.5% 라 빼먹으면 슬라이더 100% 가 거부된다).
  - UI: `VipBadge.tsx`(헤더 이름 옆·모바일 더보기·랭킹 행) + `VipModal.tsx`(진행 막대·%·남은 거래대금·누적/낸 수수료·주변 등급표 + "계속 이어집니다(상한 없음)" 행), `OrderPanel` 정보란 예상 수수료+등급/요율. **⚠ 등급 기준은 서버 `loadState`(vipTiers/vipFrom/vipCurve) 값을 그대로 쓴다** — 클라에 공식을 또 적으면 서버 기준이 바뀔 때 화면만 틀려진다. 진행률 = `(누적 − vipFrom) / (vipNextAt − vipFrom)`.
  - **⚠ 큰 금액 표시는 `fmtKor`(만/억/조), 반올림이 아니라 내림** — 999,999 를 "100만"으로 올려 보이면 기준선을 넘은 것처럼 읽힌다.
- **아직 없음**: 펀딩비.

### 원화 마켓 — 빗썸 19종(BTC·ETH·SOL·F + MERL·GHX·BOBA·MOVE·HFT·BMT·WAXP·BREV·OSMO·TAIKO·ROA·AGI·DEBIT·PUFFER·MAY, 원화 지갑, 2026-09-24)

- **⚠⚠ 지갑이 둘이고 크로스 담보는 지갑별이다.** 원화 심볼은 `users.krw_balance`, 나머지(가상 포함)는 `users.balance`. 증거금·손익·수수료·지정가 잠금/환불·강제청산이 전부 **그 심볼의 결제통화 지갑 안에서만** 일어난다. 그래서 **잔고 SQL 에 컬럼을 하드코딩하지 말고 `balColOf(symbol)`**(`_shared.ts`, 고정 매핑이라 인젝션 없음), **미실현 합은 `unrealizedTotal(env, uid, marks, quote)`**(quote 필수 인자 — 빠뜨리면 원화 손익(원)이 USDT 가용에 섞인다). 새 체결 경로를 추가할 때 이 둘을 안 거치면 원화 포지션의 증거금이 USDT 지갑에서 빠져나간다.
- **강제청산 = 지갑별**(`liquidateIfBankrupt` 가 통화마다 따로 판정·청산·그 통화 미체결 취소·그 컬럼 0). 한 지갑의 시세가 비면 그 지갑만 건너뛴다(빗썸이 멈춰도 USDT 판정은 돈다). 클라 청산가(`PositionsPanel`/`Chart`)도 같은 통화의 포지션·잔고만.
- **리필·랭킹 = 두 지갑 합산**(원화 ÷ 환율). 원화가 남아 있으면 리필 거부("환전해서 사용하세요"), 리필은 USDT 로 지급, 원화 시작 잔고 0. 클라 `useEquity` 가 `wallets`(지갑별)·`equity`(합산)·`rate` 를 준다.
- **VIP 거래대금·수수료 수익·fee_ledger 는 USDT 환산**(`feeAccrualStmts` 내부 `toUsdtValue` — 이 isolate 가 마지막으로 받은 환율, 없으면 1400 폴백. 원화 체결은 같은 요청에서 빗썸 시세를 먼저 받으므로 항상 채워져 있다). 잔고에서 떼는 수수료는 원.
- **환율 키 `USDTKRW`** = 1 USDT 가 몇 원(빗썸 KRW-USDT). 가격 맵(서버 `markPrices`·클라 `prices`)에 실리지만 **거래 심볼이 아니다** — `isSymbol` 은 원화를 화이트리스트(`KRW_SYMBOLS`)로만 받는다. 원화 심볼이 가격 맵에 들어가면 `fromBithumb` 가 환율도 같이 싣는다(공짜).
- **환전(`/api/convert`)**: 수수료 0, 환율은 서버가 받는다(클라 값 안 씀), 한도 = `min(잔고, 잔고 + 그 지갑 uPnL)`(미실현 이익은 못 옮기고 손실만큼은 남긴다), 가드 UPDATE 를 **단독으로 먼저** 확정한 뒤 기록 INSERT(§4 batch 함정). 기록은 `orders` 에 `symbol='USDTKRW', kind='convert', price=환율, size=USDT 수량, side long=원화→USDT`. 차트 마커는 심볼로 거르므로 안 섞인다.
- 심볼 추가 = `src/symbols.ts KRW_SYMBOLS`(+`KRW_NAMES`) **와** `functions/_shared.ts KRW_SYMBOLS` 두 곳(서버는 화이트리스트). 추가 전에 빗썸 `market_warning`(유의·경고=상장폐지 후보)과 거래대금을 볼 것 — **상장폐지 정산 규칙이 아직 없다**(가격이 영영 안 오면 그 지갑의 강제청산 판정이 계속 건너뛰어진다).
- 가격 정밀도 = 가격에서 파생(`virtualPrecision`, 유효숫자 4자리 = 빗썸 호가 단위와 일치). 지정가 반올림 없음(실제 코인과 같음). 레버리지 상한 250 동일.
- 빗썸 봉은 **KST 정렬**(4시간봉 KST 0·4·8시, 일봉 KST 자정 — 바이낸스의 UTC 정렬과 다르다). 롤업도 KST 기준. `to` 파라미터는 존 표기 없는 KST 문자열만(Z·+09:00 은 400).

### 가상 코인 — OX/USDT · EW/USDT · GN/USDT · GO/USDT · CUBE/USDT · LOL/USDT (서버 = `functions/api/order.ts` + `functions/api/spot.ts`) — 실제 코인과 동일한 레버리지, 체결가만 봇이 생성

> **상세는 [docs/VIRTUAL_COIN.md](docs/VIRTUAL_COIN.md)** — **관심도·business time·tether 제거(2026-09-23, 맨 앞 절이 우선)**, 봇 심리 모델(국면/탐욕·공포/세션/코일/저항·지지), 체결 미세구조(호가 바운스·flurry·스톱헌팅·아이스버그), 호가창 지속/취소(`prevBook`), 수량 계층 분포(`SIZE_TIERS`), `book_json`/`tape_json`/`live_json` 링 버퍼, 캔들 영속(`PERSIST_INTERVALS`/`open_at`·`close_at`), 벽 존중, 봇 수수료·재고 정산, 매칭 엔진(시장가/지정가/sweep/`Aggressor`), 유효숫자 4자리 틱. **그 파일이 규칙의 진실원본**이고 여기엔 손댈 때 반드시 지킬 것만 적는다.

- **⚠⚠ 상장·상폐는 코드가 아니라 화면에서 한다(2027-01-01, `functions/_coins.ts` · `api/coins.ts` · `CoinAdmin.tsx`)** — 운영자 계정(Pages 비밀값 `COIN_ADMINS` = 사용자 **id** 쉼표 구분, 비면 아무도 못 한다)의 계정 메뉴 → **코인 관리**. 배포·마이그레이션 없음. 코인 하나 = `spot_bot_state` 한 행이고 **행이 없으면 그 코인은 없다**(어떤 경로도 행을 되살리지 않는다 — 유저 체결의 기준가 문장도 UPSERT 가 아니라 UPDATE). 규칙:
  - **목록은 캐시, 돈은 행** — isolate 캐시(`coinsForClient`·`entryRefusal`)는 화면 목록과 미리 거절에만 쓴다. 체결·정산은 그 batch 에서 읽은 행과 커밋 순간의 가드(`coinOpenGuardStmt` — 포지션을 여는 `positionAddStmts`·지정가·조건부 INSERT 전부)로 정한다. 새 진입 경로도 이 가드를 지나야 한다. `isVirtualSymbol` 은 이름 모양만 본다(클라·서버 같은 규칙).
  - **상장 전**(`list_at` > 지금): 목록·카운트다운만. 주문 403, 봇·캔들 없음, 클라 폴링 없음. 시각이 되면 첫 폴링(1초)이나 cron(1분)이 상장가에서 시장을 연다(`last_run` = 상장 시각이 그 출발점). `list_at` NULL = 처음부터 있던 코인.
  - **상폐 예약**(`delist_at`): 그 시각까지 거래는 되지만 **유저 체결이 가격을 옮기지 않는다**(`USER_IMPACT_SQL`) — 정산 시각이 공개돼 있어, 직전에 크게 사서 정산가를 올리고 정산으로 충격 없이 빠지는 길을 막는 것이다. 되돌리지 말 것.
  - **상폐**: 처음 본 요청(폴링·cron)이 정산가를 **한 번만** 정하고(공정가 `fair` — 벽에 갇힌 ref_price 가 아니다) 유저마다 다음 평가(`settleDelisted`)가 포지션을 그 값에 정산(kind='delist', 수수료 0)·대기 지정가 환불·조건부 삭제. 10분 뒤부터 cron 이 차트 기록을 분당 100행씩(오늘 계량 2만 미만일 때만, 3일 안 산 코인은 6만) 지우고 행까지 지우면 같은 이름을 다시 쓸 수 있다 — OX·EW 는 한 달 넘게 걸린다.
  - 동시에 14종까지(`MAX_COINS` — 예약된 상장·상폐까지 셈). 실제 코인(USDT 38·원화 19)은 대상이 아니다. ⚠ `schema.sql` 의 시작 코인은 **표가 비어 있을 때만** 들어간다(재적용이 상폐한 코인을 되살리지 않게).
- 가상 코인은 전부 **페어 파라미터**로 흐른다 — 심볼 하드코딩 금지. ⚠ **코인 하나의 값**(2027-01-01 실측, 상세 §6 "5차"): 아무도 안 봐도 D1 쓰기 **하루 ~1,600행**(무료 한도의 1.6% — 분마다 상태 행 1) · DB **월 ~3MB**(1분봉) · 봇 버스트 요청의 D1 호출 1개(커밋 batch — 읽기 batch 는 전 코인 공유). 2026-11-20 에 cron 을 DO 요청 둘(봇/트리거)로 나눠 **쿼리 한도는 코인 수의 벽이 아니다** — 먼저 닿는 건 **계량기 차단선**이다: 가장 바빴던 날(2026-11-21, 체결 2,366건)이 되풀이돼도 새 진입 차단선(80,000) 아래인 건 **14종까지**(코인 하나 = 계량 하루 1,682, 계산은 docs/VIRTUAL_COIN.md "코인을 늘릴 때"). 체결 계량 단가는 이미 실측에 맞춘 값(20행, §6)이라 더 내려서 늘릴 수 없다.
- OX 는 다른 38종과 **완전히 동일한 코드**(order.ts/OrderPanel/PositionsPanel 에 가상 분기 없음)로 거래되고, 유일한 차이는 체결가 소스(`fetchPrice` 의 `isVirtualSymbol` 분기 → 봇 기준가 `spot_bot_state.ref_price`).
- **봇은 무한 유동성 공급자** — 호가 에스크로·잔고 가드를 절대 붙이지 않는다(음수 재고 정상). 체결 뒤 재고/현금 정산만 `botFillStmts` 로 합계 batch 1회. 봇은 `fee_ledger` 에 행을 남기지 않는다(카운터만).
- **봇 경로에 "행을 남기는" 설계 금지** — 매 틱 교체되는 스냅샷(사다리·테이프·진행 중 캔들)은 상태 행의 JSON 칸(`book_json`/`tape_json`/`live_json`)에 담는다(쓰기 비용 0). 새 INSERT 를 넣을 땐 "누가 언제 지우나"를 반드시 같이 정할 것. 체결 테이프는 봇·유저 모두 `tape_json` 에(§ 위 유저 프린트).
- 틱은 순수 계산(`simulateTick`), N틱 메모리 → 커밋 1회 = 1행(`runBotTicks`). 커밋은 가드가 선점을 겸하고(⚠ **`last_run` + `ref_price` + `book_version` + 테이프 길이** — 유저 체결은 last_run 을 안 건드리므로 last_run 만 보면 체결 전에 계산한 봇 틱이 체결 뒤에 커밋돼 시장충격·먹은 호가를 되돌렸다. 테이프 길이는 그 사이 붙은 유저 프린트를 옛 테이프로 덮어쓰지 않게), 진 쪽은 가격 경로를 빈 배열로 반환한다. 닫힌 캔들 flush 도 같은 가드.
- **⚠⚠ 버스트(여러 틱)의 중간 틱은 사다리를 만들지 않는다**(`simulateTick(…, { skipBook, debt })` → `LadderDebt`, 2026-10-01) — 체결·캔들은 사다리와 무관하고 커밋되는 건 마지막 사다리뿐이라, 지나간 범위(합집합)·교체 속도(pace 합)만 넘겨 마지막 틱이 한 번에 만든다(폴링 1틱은 예전과 동일). **테이프는 700건을 풀지 않고 문자열로 다룬다**(`appendTape`/`tapeTail` — 항목 경계 `],[` 에 기댄다. ⚠ `tape_json` 에 serializeTape 아닌 형식을 쓰지 말 것). 둘 다 cron CPU 초과 수정의 핵심이다(§6).
- **⚠⚠ 관심도 = 시장 시간이 흐르는 속도(2026-09-23)**. 가격·국면·심리·호가 교체는 전부 business time `h = (이 틱이 덮는 벽시계 초/3) × 관심도` 로 진행한다 — 한산하면 체결 0~1건·호가 정지, 거래가 몰리면 1초에 몇 틱치 시장. 틱이 덮는 초(`dtSec`)는 `runBotTicks` 가 `last_run` 에서 잰다 → **폴링(1초 틱)과 cron(5초 틱)이 벽시계 기준 같은 시장**(예전엔 보고 있으면 5배 빨랐다). 새 항을 넣을 땐 **AR 계수는 `^h`, 사건은 `1−e^(−율×h)`, 이동은 `×h`, 노이즈는 `×√h`** — 틱당 상수 금지. 관심도의 자기 흥분(사건→관심)은 **포화(`BUZZ_SAT`) 필수**(없으면 상한에 고착), 뉴스 도착률은 화제성에 √ 로만.
- **⚠⚠⚠ 가격의 방향은 읽히지 않는다 — 산술 마팅게일(2026-10-28, "좀만 눈치보면 돈 불릴 수 있겠다" 제보)**. 이번 틱 수익률은 **부호 대칭 충격뿐**(노이즈·팻테일·점프·방향 뉴스 전부 부호 반반)이라 `E[다음 공정가] = 지금 공정가` — 선물 손익이 가격에 선형이라 어떤 차트 전략도 기대값 0 이다. 예전엔 모멘텀(drift AR(1)·국면 bias·돌파/연쇄/코일/뉴스 킥)과 되돌림(적정가 REVERT·저항/지지 마찰·라운드넘버 자석)이 전부 유저가 볼 수 있는 경로에서 나와 10초 모멘텀 IC 0.58, 20분 이평 괴리 역추종 15분 +51bp 였다(`sim:edge`). **심리(국면·탐욕/공포·고저점·라운드넘버)는 크기와 모양만 바꾼다** — 변동성·거래량·호가 두께·체결 성격·관심도. 저항/지지·라운드넘버는 근처에서 변동성이 죽는 것(머뭇거림), 돌파·코일 해제는 변동성·관심도 폭발. `drift` 칸 = 군중이 체감하는 추세(심리 입력일 뿐). ⚠ **새 항을 넣을 땐 그 항의 기대값이 유저가 볼 수 있는 무엇(가격 경로·테이프·호가·시각)에 따라 달라지는지부터 물을 것** — 달라지면 그게 엣지다. 바꿨으면 `npm run sim:edge`. 기준선 tether·`DRIFT_TRIM`·국면 bias 는 없다(편향이 구조적으로 0 이라 맞출 게 없고, 로그 가격은 단위당 −½·분산만큼 내려간다 — 산술 마팅게일의 성질, 하루 ~0.5~1%). 상세 docs/VIRTUAL_COIN.md 맨 위 절.
- 진폭은 `MOVE_SCALE`(0.2) — 가격 단위 상수엔 ×, 가격 거리에 곱하는 심리 계수엔 ÷. 움직임의 크기는 `TICK_NOISE` × 실효 변동성 × 국면 배수 × 머뭇거림 × **관심도^0.3**(상한 1.7배, `VOL_INTEREST_*` — 추세 없이 "한산한 1분봉 + 큰 시간봉"을 만들려면 큰 움직임이 붐비는 구간에 몰려야 한다. 0.5·상한 없음이면 사건→관심→변동성이 서로를 키워 일간 범위 100% 로 폭주했다). **공정가(`fair`, 상태 `ref`)와 체결 가능한 가격(`ref_price`, `TickResult.px`)은 다를 수 있다** — 유저 벽이 체결 가격만 가두기 때문(아래 벽 항목). 공정가는 틱에 스냅하지 않고, 유저 체결이 ref_price 를 옮기면 같은 문장(`USER_IMPACT_SQL`)이 fair 도 같은 비율로 옮긴다(`toBotState` 는 fair 를 그대로 이어 쓴다 — ⚠ ref_price 를 쓰는 새 경로는 반드시 이 조각을 붙일 것, 안 그러면 다음 봇 틱이 그 시장충격을 지운다). 틱의 마지막 체결을 ref 에 강제하지 않는다(모든 체결은 bid/ask). 한산한 시장의 봉은 곧 스프레드 폭이라 미세구조도 진폭에 맞췄다(스프레드 0.035%×배수, 격자 스냅은 반 스프레드 안에서만, 파고들기 ×√MOVE_SCALE). **호가는 틱에도 바깥쪽으로**(매수 내림·매도 올림) — 가장 가까운 틱으로 반올림하면 무반올림 공정가를 넘어 역전된다. **모듈 상수는 위에 정의된 상수만 참조**(아래 것을 쓰면 TDZ/NaN).
- **가격·심리 파라미터를 바꿨으면 `npm run sim:edge` + `npm run sim:bot`** — sim:edge 합격 = 관측 신호 |IC| ≲ 0.02 이고 엣지가 0 과 구별 안 됨(꼬리가 두꺼워 별표가 가끔 뜬다 — 두 번 돌려 같은 칸이 같은 부호로 되풀이되면 진짜). sim:bot 합격선(1초 틱, 2026-10-28): 관심도 중앙 ~0.17·한산(<0.25) 60%대·과열(>2) ~1.4%, 1분봉 평균 ~0.24%·한산 ~0.09%·과열 ~2.4%, 시간봉 중앙 ~1.7%(p90 ~7%), 일간 범위 ~20~30%, 체결 없는 초(한산) ~70%, 상승틱 매수라벨 80%+, 시작가 0.2/1/5 → 하루 뒤 셋 다 0 근처, 국면 수명 ~80·평균 공포 ~0.2·점유율 calm 34/rally 31/pullback 28/panic 4/euphoria 4, 1초·5초 틱의 벽시계 지표 일치. ⚠ 예전 합격선 "추세효율 ≥0.55·acf1 ≈ 0.5·되돌려주는 몫 <55%"는 **예측 가능성 그 자체**라 폐기했다(지금 추세효율 ~0.21 = 랜덤워크). `MOOD_PERSIST+HERD_GAIN<1` 유지.
- 크기 분포·호가 물량을 바꿨으면 sim 이 아니라 **상태 고정 A/B**(`simulateTick` 20만 회)로 "평균 보존"을 잰다(`SIZE_TIER_MEAN`/`FLOW_NORM`/`FLURRY_MEAN` 정규화). 쪼개기(`SLICE_CHANCE`)는 뽑힌 수량과 무관하게 결정.
- 체결 라벨은 **누가 호가를 때렸나**(원인)에서 나온다 — 가격과 독립적으로 뽑지 말 것. 유저 주문은 `Aggressor`(resting 지정가가 봇에 채워지면 라벨만 반전, buyer/seller·잔고는 `userSide`).
- 호가 사다리는 이전 틱을 물려받는다(`prevBook`) — 체결(테이프)을 먼저 찍고 그 고저로 사다리를 만든다. 슬롯 귀속은 지터 뺀 `LEVEL_STEP` 격자 중심, 생존 주문을 먼저 다 앉히지 말고 슬롯마다 배정, 배정은 새 호가보다 먼저. 사다리 기하(`SPREAD_BASE`/`LEVEL_STEP`/`LEVEL_JITTER`)는 한 곳에만. 라운드 가격 벽은 `priceHash` 로 고정.
- 격자 스냅은 반드시 1e-9 오차 흡수와 함께(`humanQuotePrice`/`OrderBook.snapToGrid`). 가격 관련 상수는 절대값이 아니라 "틱 몇 개"로(`roundVirtual`/`virtualTick`, 유효숫자 4자리). 기준가 클램프는 `VIRTUAL_PRICE_MIN/MAX`(1e-12~1e12) 안전장치일 뿐 — 시세 하한을 거기 적지 말 것.
- **봉은 시각이 되면 생긴다**(`spot.ts fillEmptyBars`, 2026-10-25) — 저장된 봉은 그 버킷의 첫 체결로만 생기므로, 최신 페이지 응답은 체결 없던 버킷(지금 막 시작한 봉 포함)을 **직전 종가의 빈 봉**(OHLC = 직전 종가, 거래량·방향별 거래량 0)으로 채운다(메모리 계산, D1 0). 예전엔 한산하면 새 1분봉이 :00 이 아니라 첫 체결(몇 초 뒤)에야 떴다. ⚠ 끝만이 아니라 사이 빈 버킷도 채워야 한다 — 폴링이 받는 구간이 매번 달라 빈 봉이 사라졌다 나타났다 한다(1초봉). 과거 페이지(`endTime`)는 채우지 않는다.
- 캔들 봉(`CandleBar`)은 OHLCV 에 **테이커 방향별 거래량 `buy`/`sell`** 을 같이 싣는다(`sideVol(테이프에 찍는 taker 라벨, 수량)`) — 가상 코인 24시간 체결강도의 유일한 출처다. 새 체결 경로가 빠뜨리면 타입 오류가 난다.
- 캔들 upsert 에 넘기는 `now` 는 그 체결이 실제로 일어난 시각(과거 시각이면 마감된 봉이 변조된다). 저장 인터벌은 1m/1h/1d 뿐, 나머지는 조회 시 롤업 — 새 인터벌은 그 셋의 정수배여야 한다.
- **⚠⚠ 봇의 1분봉은 "분마다 한 행"이 아니다(2026-11-20, `spot.ts` § 닫힌 1분봉 묶음)** — 닫힌 1분봉은 상태 행의 `pack_json`(대기 묶음)에 붙였다가 그 시간이 끝나면 **한 시간치를 `spot_candle_packs` 한 행**으로 넘긴다(분마다 넣던 시절엔 그 INSERT 가 쓰기의 52% 였다 — 새 행은 행 1 + PK 인덱스 1). 그래서 1분봉 하나가 사는 곳이 **넷**이다: ①`spot_candles` 분 단위 행(유저 체결 — 예전 그대로 그때그때 upsert + 묶음 이전의 옛 봇 봉) ②묶음 테이블 ③대기 묶음 ④진행 중 봉(`live_json`). **읽는 곳은 `assembleSourceBars` 하나**(시가·종가 = 찍힌 시각, 고저 = 극값, 거래량 = 합 — `CANDLE_UPSERT_SQL` 과 같은 규칙이어야 봉이 자리를 옮길 때 값이 안 바뀐다) — 1분봉을 읽는 새 코드를 `spot_candles` 만 보게 쓰지 말 것(묶음 이후 구간이 통째로 빈다). ⚠ 봇 봉은 **(버킷, 시가 시각)으로 한 번만** 센다(통합 폴링은 대기 묶음을 "이 요청의 봇 틱이 쓴 값"으로 받고 테이블은 그 뒤에 읽어, 정각 무렵 같은 봉이 양쪽에 보일 수 있다). ⚠ 넘기는 기준은 벽시계가 아니라 **진행 중 1분봉이 속한 시간**(봉은 다음 체결 때 닫힌다), 같은 시간의 묶음이 또 오면 덮지 않고 **덧붙인다**(`||`), flush 문장엔 커밋과 같은 가드. 1h·1d 는 묶지 않는다. 바꿨으면 `npm run check:candles`.
- **⚠ 1분봉 보관 기간 = 90일**(2026-11-20, `spot.ts RETAIN_1M_MS`/`retainFloor`) — 1분봉과 그걸 굴려 만드는 3m~30m 는 최근 90일만(과거 페이지가 그 하한(정각 정렬)에서 `more:false`), 1h·1d 는 영구. 지우기는 **묶음이 넘어가는 정각에** 같은 batch 로: 90일 지난 묶음 행(한 시간에 1행 = 쓰기 2) + `PACK_START_MS` 뒤의 유저 체결 1분 행. 멱등이라 가드 없음. ⚠ 묶음 이전의 옛 1분 행(~34만·~50MB)은 **읽기에서만 숨기고 지우지 않는다** — 행 하나 지우는 데도 쓰기 2라 다 지우면 ~68만 쓰기다(고정 용량이라 둔다). DB 정상 상태 = 코인당 ~10MB + 옛 행 ~50MB.
- **⚠⚠ 걸려 있는 유저 지정가는 전부 봇 가격의 경계다**(`spot.ts pickWalls`, 2026-10-02 — 예전엔 현재가 너머의 비-marketable 주문만). 유저 매수 B 가 있으면 봇 기준가·mid·체결은 B 아래로 못 가고, **B 이하에 찍힐 봇 체결은 테이프에 찍지 않고 그 물량을 B 가격의 흡수 호가로** 낸다(sweep 이 유저 가격 B 에 체결 — 유저 체결로 찍힌다). 매도는 대칭. 예전 규칙은 "현재가보다 위의 매수"를 뺐는데, 큰 매수가 사다리를 먹으면 기준가가 체결 평균(그 매수 아래)으로 내려가 그 순간 벽에서 빠져 **봇이 그 매수를 건너뛰고 아래에서 봇끼리 체결**했다(제보: 0.7 에 1조 개 매수에도 0.68 에 체결). ⚠⚠⚠ **벽이 가두는 건 체결 가능한 가격(`px` → `ref_price`·마크·트리거 경로)뿐이고 공정가(`fair`)는 벽 너머로 계속 흐른다**(2026-10-28) — 예전엔 공정가 자체를 벽에 붙여 다음 틱이 거기서 출발해서 벽이 **반사벽**이었고, 벽 체결에 역선택이 없어 "현재가 ±0.1~0.2% 에 지정가 벽을 깔고 왕복"이 시뮬로 하루 +50%(벽 명목 대비)였다. 지금은 공정가가 벽 너머로 반 스프레드 넘게 가면 봇이 **벽 전부를** 받아가고(deep — 모두가 비싼 매수에 던지는 것), 벽이 사라지면 가격이 공정가로 간다(벽에 체결된 쪽이 역선택을 진다). 흡수 호가는 ①봇 자기 호가와 교차하지 않을 때만(공짜 차익 방지) ②그 가격의 주문이 지금 체결될 수 있을 때만(`readyAt` = 부분 체결 + `PARTIAL_FILL_COOLDOWN_MS`, 대기 중엔 "매도호가가 보이는데 안 채워지는" 모습이 된다) 낸다. 유저 주문끼리 교차하면(같은 계정 양방향 등) 둘 다 지킬 수 없어 그때만 예전 규칙. ⚠ 유저끼리는 아직 직접 체결되지 않는다 — 유저 시장가가 봇 사다리를 먹다 다른 유저의 지정가를 지나쳐 갈 수 있다(다음 봇 틱에 기준가는 벽으로 돌아온다). 바꿨으면 `npm run check:walls`. `sweepRestingOxPendings` 는 요청당 **실제 체결** `MAX_SWEEP_FILLS`(1)까지, 사다리에 안 걸리는 주문은 메모리에서 미리 거른다(트리거 평가도 `crossingOxPendings` 로 같은 거르기). ⚠ cron 은 커밋 뒤 sweep 하지 않는다 — 같은 실행의 `sweepTriggers` 가 대신한다.
- `spot_orders` 테이블은 아무도 읽지도 쓰지도 않는다(롤백 여지로 정의만) — 새 코드에서 참조 금지.

## 5. 빌드 / 실행 / 배포

```bash
npm install
npm run dev          # 프론트 개발 서버 (Vite) — /api 는 안 뜸(아래 pages dev 사용)
npm run build        # tsc -b && vite build → dist/
npm run lint         # 타입체크

# 백엔드까지 로컬 구동 (D1 + functions):
npm run build
npx wrangler pages dev dist        # wrangler.toml 의 D1 바인딩·.dev.vars 사용
```

### Cloudflare 설정 (완료 상태, 2026-07-14) — **바인딩=wrangler.toml / 시크릿=CLI**
- **D1**: `ox64` (database_id `f32f600e-49ad-4026-843f-84f34a62df3c`), 스키마 적용 완료(현재 테이블 목록은 §2 의 `schema.sql` 항목 — **신규 테이블/컬럼은 코드 배포 전에 아래 마이그레이션을 먼저 적용**할 것). 바인딩은 `wrangler.toml` 의 `[[d1_databases]] binding="DB"` 로 코드 관리 → Git 배포가 자동 적용(대시보드 바인딩 UI 는 "managed through wrangler.toml" 로 잠기며, 이게 정상 — 코드가 진실원본).
- **⚠ 컬럼 마이그레이션(최초 1회, 수동)**: `CREATE TABLE IF NOT EXISTS` 는 이미 존재하는 prod 테이블에 새 컬럼을 추가해주지 않는다. 새 컬럼이 생길 때마다 `schema.sql` 맨 아래에 주석 처리된 `ALTER TABLE` 블록을 추가해두니, 배포 후 해당 줄들을 **한 번만** 직접 실행할 것:
  - `npx wrangler d1 execute ox64 --remote --command "ALTER TABLE positions ADD COLUMN stop_loss REAL"` / 동일하게 `take_profit REAL` (지정가/SL/TP)
  - `npx wrangler d1 execute ox64 --remote --command "ALTER TABLE users ADD COLUMN refill_count INTEGER NOT NULL DEFAULT 0"` / 동일하게 `refill_date TEXT` (강제청산 리필)
  - `npx wrangler d1 execute ox64 --remote --command "ALTER TABLE users ADD COLUMN ox_balance REAL NOT NULL DEFAULT 100"` (OX 현물 거래) — `spot_orders`/`spot_trades`/`spot_bot_state` 는 신규 테이블, 봇 유저 2행은 `INSERT OR IGNORE` 라 `--file=./schema.sql` 재적용만으로 자동 생성/시딩됨(ALTER 불필요)
  이미 실행했다면 재실행 시 "duplicate column name" 에러 발생(무시 가능, 이미 적용됐다는 뜻).
  - **⚠ `spot_candles`(OX 영속 캔들, 2026-07-19)**: 신규 테이블이라 `CREATE TABLE IF NOT EXISTS` 라 `--file=./schema.sql` 재적용만으로 생성된다(ALTER 불필요). **코드가 이 테이블을 참조하므로 코드 배포 전에 먼저 생성돼 있어야 한다**(없으면 봇/유저 체결 batch 가 통째로 실패) — prod 엔 이미 적용 완료(`num_tables` 8). 로컬은 `--local --file=./schema.sql`.
  - **⚠ `spot_bot_state` 봇 심리 컬럼(2026-07-20)**: `npx wrangler d1 execute ox64 --remote --command "ALTER TABLE spot_bot_state ADD COLUMN drift REAL NOT NULL DEFAULT 0"` 및 동일 형식으로 `vol REAL NOT NULL DEFAULT 1` / `sentiment REAL NOT NULL DEFAULT 0` / `anchor REAL NOT NULL DEFAULT 0` / `regime TEXT NOT NULL DEFAULT 'calm'` / `regime_ticks INTEGER NOT NULL DEFAULT 0`. **코드(`nextMarketState` 상태 로드/저장)가 참조하므로 코드 배포 전에 먼저 적용돼 있어야 한다** — prod 엔 이미 적용 완료. 전부 DEFAULT 가 있어 기존 행도 그대로 동작(anchor=0 은 "미초기화"라 첫 틱에 현재가로 자동 세팅).
  - **⚠ `spot_bot_state` 고점/저점 기억 컬럼(2026-08-12, 탐욕/공포 심화)**: `npx wrangler d1 execute ox64 --remote --command "ALTER TABLE spot_bot_state ADD COLUMN peak REAL NOT NULL DEFAULT 0"` 및 동일 형식으로 `trough REAL NOT NULL DEFAULT 0`. **코드(`nextMarketState` 가 읽고 `marketMakerTick` 이 UPDATE)가 참조하므로 코드 배포 전에 먼저 적용돼 있어야 한다** — 없으면 봇 틱 batch 가 통째로 실패해 시장이 멈춘다. prod·로컬 적용 완료. DEFAULT 0 = 미초기화라 기존 행도 첫 틱에 현재가로 자동 세팅. 컬럼이 늘어도 UPDATE 는 여전히 1행이라 **D1 쓰기 비용은 그대로**다(§6).
  - **⚠ `pending_orders.reduce_only`(지정가 청산, 2026-07-19)**: `npx wrangler d1 execute ox64 --remote --command "ALTER TABLE pending_orders ADD COLUMN reduce_only INTEGER NOT NULL DEFAULT 0"`. **코드(limitClose INSERT)가 이 컬럼을 참조하므로 코드 배포 전에 먼저 적용돼 있어야 한다** — prod 엔 이미 적용 완료. 재실행 시 "duplicate column name"(무시 가능).
  - **⚠ `conditional_orders`(조건부/스탑 주문, 2026-07-24)**: 신규 테이블이라 `CREATE TABLE IF NOT EXISTS` — `npx wrangler d1 execute ox64 --remote --file=./schema.sql` 재적용(멱등) 또는 `npx wrangler d1 execute ox64 --remote --command "CREATE TABLE IF NOT EXISTS conditional_orders (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL, size REAL NOT NULL, leverage INTEGER NOT NULL, trigger_price REAL NOT NULL, trigger_dir TEXT NOT NULL, created_at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS idx_conditional_user ON conditional_orders(user_id);"` 로 생성. **코드(loadState/checkTriggers)가 이 테이블을 SELECT 하므로 코드 배포 전에 먼저 생성돼 있어야 한다** — 단, loadState/checkTriggers 는 이 조회를 try/catch 로 감싸 미생성 시에도 앱 전체가 500 이 되진 않게 방어함(조건부 기능만 비활성). conditionalOpen(INSERT)만 테이블 없으면 500.
  - **⚠ `conditional_orders` 무한 반복 컬럼(2026-07-28)**: `npx wrangler d1 execute ox64 --remote --command "ALTER TABLE conditional_orders ADD COLUMN repeating INTEGER NOT NULL DEFAULT 0"` 및 동일 형식으로 `armed INTEGER NOT NULL DEFAULT 1` / `rearm_price REAL` / `fill_count INTEGER NOT NULL DEFAULT 0` / `max_fills INTEGER` / `repeat_mode TEXT NOT NULL DEFAULT 'continuous'` / `cooldown_ms INTEGER NOT NULL DEFAULT 0` / `last_fill_at INTEGER`. **코드 배포 전에 먼저 적용돼 있어야 한다**(읽기 경로는 기본값으로 방어하지만 `conditionalOpen` INSERT 가 컬럼을 참조) — prod 엔 이미 적용 완료. 전부 DEFAULT 가 있거나 NULL 허용이라 기존 행도 그대로 1회성 주문으로 동작.
  - **⚠ `usage_meter`(D1 쓰기 예산 계량기, §6, 2026-08-01)**: 신규 테이블이라 `--file=./schema.sql` 재적용 또는 `npx wrangler d1 execute ox64 --remote --command "CREATE TABLE IF NOT EXISTS usage_meter (day TEXT PRIMARY KEY, rows_est INTEGER NOT NULL DEFAULT 0)"`. **코드(`_budget.ts` 가 SELECT/UPSERT)가 참조하므로 코드 배포 전에 먼저 생성돼 있어야 한다** — 조회는 try/catch 로 0 을 반환해 방어하지만(계량기 고장이 봇을 멈추면 안 됨) `meterStmt` 는 봇 틱 batch 안에 있어서 테이블이 없으면 **봇 틱이 통째로 롤백된다**(시장 정지). prod 적용 완료.
  - **⚠ `puzzle_stats`/`puzzle_games`(퍼즐게임, §7, 2026-07-25)**: 신규 테이블이라 `CREATE TABLE IF NOT EXISTS` — `npx wrangler d1 execute ox64 --remote --file=./schema.sql` 재적용만으로 자동 생성된다(ALTER 불필요). **`/api/puzzle` 코드가 이 테이블들을 참조하므로 코드 배포 전에 먼저 생성돼 있어야 한다** — 트레이딩(`/api/state` 등) 과는 완전히 분리된 라우트라 이 테이블이 없어도 트레이딩 쪽은 영향 없고, `/api/puzzle` 만 500 이 된다(방어적 try/catch 없음 — 격리돼 있어 불필요 판단).
  - **⚠⚠ 무료 플랜 전환 마이그레이션(2026-08-14)** — 아래 5줄. **전부 코드 배포 전에 먼저 적용해야 한다**(봇 상태 UPDATE·sweep 이 이 컬럼들을 참조하므로, 없으면 봇 틱 batch 가 통째로 롤백돼 시장이 멈춘다). prod·로컬 적용 완료:
    `ALTER TABLE spot_bot_state ADD COLUMN live_json TEXT` / `pend_notional REAL NOT NULL DEFAULT 0` / `pend_rows INTEGER NOT NULL DEFAULT 0` / `pend_ticks INTEGER NOT NULL DEFAULT 0` / `ALTER TABLE pending_orders ADD COLUMN last_fill_at INTEGER`
    그리고 **인덱스 교체**(쓰기 비용 증가 0, 읽기 96% 감소): `CREATE INDEX IF NOT EXISTS idx_orders_user_created ON orders(user_id, created_at)` + `DROP INDEX IF EXISTS idx_orders_user` + `DROP INDEX IF EXISTS idx_fee_ledger_time`(읽는 코드가 없는데 체결마다 1행씩 비용만 냈다).
    **⚠ `usage_meter` 의 오늘 행은 전환 시 한 번 리셋해야 한다** — 예전 단가(틱당 7행)로 쌓인 값이라 새 임계값(§6, 일 8만)에서 즉시 차단이 걸린다. `DELETE FROM usage_meter WHERE day = <오늘 KST>`.
  - **⚠ `spot_candles.open_at`/`close_at`(캔들 시가 오염 수정, 2026-09-02)**: `npx wrangler d1 execute ox64 --remote --command "ALTER TABLE spot_candles ADD COLUMN open_at INTEGER NOT NULL DEFAULT 0"` 및 동일 형식으로 `close_at INTEGER NOT NULL DEFAULT 0`. **코드 배포 전에 먼저 적용돼야 한다** — 모든 체결의 캔들 upsert 와 봇의 캔들 flush 가 이 컬럼을 쓰므로 없으면 체결 batch 가 통째로 롤백된다(= 거래가 멈춘다). prod·로컬 적용 완료. 기존 행은 0(=가장 이른 시각)이라 시가가 예전 값 그대로 유지되고, 배포 시점에 진행 중이던 버킷 하나만 해당된다.
  - **⚠ `spot_candles.buy_volume`/`sell_volume`(가상 코인 체결강도, 2026-10-17)**: `npx wrangler d1 execute ox64 --remote --command "ALTER TABLE spot_candles ADD COLUMN buy_volume REAL"` 및 동일 형식으로 `sell_volume REAL`. **코드 배포 전에 먼저 적용돼야 한다** — 모든 가상 코인 체결의 캔들 upsert 와 봇 flush 가 이 컬럼을 쓰므로 없으면 체결 batch 가 통째로 롤백된다. NULL 허용이라 기존 봉은 "방향 정보 없음"(체결강도 합산에서 빠진다). 둘을 따로 두는 이유: 컬럼이 생길 때 진행 중이던 봉은 volume 에 그 전 몫이 섞여 `volume − buy` 가 틀린다. prod·로컬 적용 완료, cron 재배포.
  - **⚠ `spot_bot_state.pack_json` + `spot_candle_packs`(1분봉 묶음, 2026-11-20)**: `npx wrangler d1 execute ox64 --remote --command "ALTER TABLE spot_bot_state ADD COLUMN pack_json TEXT"` + `CREATE TABLE IF NOT EXISTS spot_candle_packs (pair TEXT NOT NULL, interval TEXT NOT NULL, bucket INTEGER NOT NULL, bars TEXT NOT NULL, PRIMARY KEY (pair, interval, bucket))`(또는 `--file=./schema.sql`). **코드 배포 전에 먼저** — 봇 커밋 UPDATE 가 `pack_json` 을 쓰고 캔들 조회가 묶음 테이블을 읽으므로 없으면 봇 틱이 통째로 롤백되고 차트가 빈다. 옛 코드와 섞여 돌아도 안전하다(옛 코드는 `pack_json` 을 안 건드리고 닫힌 1분봉을 예전처럼 행으로 넘기며, 새 조회는 둘을 합쳐 읽는다) — 그래도 **Pages(조회)를 먼저, cron 을 나중에** 배포할 것(반대면 그 사이 옛 조회가 대기 묶음의 봉을 못 봐 차트에 빈 봉이 보인다). ⚠ 코드를 되돌리면 묶음 이후의 1분봉이 차트에서 안 보인다(지워지진 않는다 — 다시 올리면 돌아온다). prod·로컬 적용 완료.
  - **⚠ `spot_bot_state.interest`/`hype`/`fair`(관심도, 2026-09-23)**: `npx wrangler d1 execute ox64 --remote --command "ALTER TABLE spot_bot_state ADD COLUMN interest REAL NOT NULL DEFAULT 0"` 및 동일 형식으로 `hype REAL NOT NULL DEFAULT 0` / `fair REAL NOT NULL DEFAULT 0`. **코드 배포 전에 먼저 적용돼야 한다** — 봇 커밋 UPDATE 와 유저 체결의 기준가 문장(`USER_IMPACT_SQL`)가 참조하므로 없으면 봇 틱과 OX/EW 체결 batch 가 통째로 롤백된다. 전부 DEFAULT 0(=미초기화)이라 첫 틱에 스스로 초기화. 적용 직후 1회 `UPDATE spot_bot_state SET drift = drift * 0.2, peak = ref_price, trough = ref_price, anchor = ref_price`(예전 진폭 기준 상태를 새 게이지로 보면 공포 100% 로 시작한다). prod·로컬 적용 완료.
  - **⚠ `users.krw_balance`(원화 지갑, 2026-09-24)**: `npx wrangler d1 execute ox64 --remote --command "ALTER TABLE users ADD COLUMN krw_balance REAL NOT NULL DEFAULT 0"`. **코드 배포 전에 먼저 적용돼야 한다** — 강제청산 판정·loadState 가 매 폴링 SELECT 하므로 없으면 `/api/state` 부터 500(= 거래 전체 정지). prod·로컬 적용 완료. **cron 워커도 재배포**(sweep 이 `_trading.ts` 를 공유한다).
  - **⚠ `spot_bot_state.list_at`/`list_price`/`delist_at`/`settle_price`(화면에서 상장·상폐, 2027-01-01)**: `schema.sql` 맨 아래의 ALTER 넷 + **예약 상장 중인 코인의 `list_at` UPDATE**(NULL 은 "처음부터 있던 코인"이라, 빼먹으면 예약한 코인이 그 자리에서 열린다). **코드 배포 전에 먼저** — 봇·체결·`/api/state` 가 모두 읽는다. 그 뒤로 코인을 늘리고 줄이는 데는 마이그레이션이 없다. cron 워커도 재배포(정산·기록 정리가 여기서 돈다).
  - **⚠ `crate_stats`(상자깡, §10, 2026-09-10)**: 신규 테이블이라 `CREATE TABLE IF NOT EXISTS` — `npx wrangler d1 execute ox64 --remote --file=./schema.sql` 재적용으로 만들 수 있다(ALTER 불필요). **단 이 테이블만은 `loadRow` 가 "없으면 그 자리에서 만든다"** — prod 적용 당시 wrangler OAuth 토큰에 `d1` 스코프가 없어 CLI 로 마이그레이션을 돌릴 수 없었고(`code: 7403`), 완전히 격리된 신규 테이블이라 자동 생성이 안전했다. 정상 경로에선 catch 가 안 타므로 쿼리·비용 증가 0. ⚠ **컬럼을 더할 땐 이 자동 생성에 기대지 말 것** — `IF NOT EXISTS` 는 컬럼을 추가해주지 않고, 그때는 평소대로 ALTER 를 코드 배포보다 먼저 돌려야 한다. 그리고 `crate.ts` 의 `CREATE_TABLE_SQL` 과 `schema.sql` 의 정의는 **항상 같아야 한다**.
  - **⚠ `dungeon_stats`/`dungeon_rooms`/`dungeon_players`(5분 던전, §8, 2026-07-27)**: 신규 테이블이라 `CREATE TABLE IF NOT EXISTS` — `npx wrangler d1 execute ox64 --remote --file=./schema.sql` 재적용만으로 자동 생성된다(ALTER 불필요). **`/api/dungeon` 코드가 이 테이블들을 참조하므로 코드 배포 전에 먼저 생성돼 있어야 한다** — 트레이딩·퍼즐 라우트와 완전히 분리돼 있어 없어도 그쪽엔 영향 없고 `/api/dungeon` 만 500 이 된다(방어적 try/catch 없음 — 격리돼 있어 불필요 판단).
  - `idx_dungeon_players_user`(2026-10-01): 던전 폴링이 "내 방"을 user_id 로 찾을 때 전체를 읽던 것 — prod·schema.sql 적용 완료. 코드는 의존하지 않는다(성능만).
- **Secret**: `SESSION_SECRET` = `wrangler pages secret put SESSION_SECRET --project-name ox64` 로 production 에 설정됨(랜덤 32B hex). wrangler.toml 엔 두지 않음. 코인 관리 계정 = `COIN_ADMINS`(사용자 id, §4 가상 코인) · /tf 계정 = `TF_VIEWERS`(§11) — 둘 다 같은 방법이고 **새 배포부터** 적용된다.
- 재적용 명령: 스키마 `npx wrangler d1 execute ox64 --remote --file=./schema.sql` / 시크릿 `echo <값> | npx wrangler pages secret put SESSION_SECRET --project-name ox64`.
- **Pages 빌드 설정**(Git 연동): Build command=`npm run build`, Output dir=`dist`(wrangler.toml `pages_build_output_dir`). Functions 는 `functions/` 자동 번들. 바인딩/시크릿은 **새 배포부터** 적용.
- 상태 점검(데이터 안 건드림): `curl https://ox64.app/api/state` → `{"error":"unauthorized"}`(401)면 정상(함수+D1+시크릿 OK). 500 + missingEnv 메시지면 바인딩/시크릿 누락.

### 백그라운드 Cron Worker (`cron/`) — 메인 Pages 배포와 별개, **배포 완료·운영 중** (`ox64-liquidation-cron`)
- Cloudflare Pages 프로젝트는 Cron Trigger 를 지원하지 않는다(Durable Objects 도 Pages 안에서 새로 정의 불가 — 둘 다 별도 Worker 배포가 필요). 그래서 `cron/` 를 **완전히 별개의 Workers 프로젝트**로 배포했다(Git 연동 Pages 배포로는 자동 적용되지 않음 — Pages 를 재배포해도 이 Worker 는 그대로 유지됨).
- 배포 URL: `https://ox64-liquidation-cron.erinwaveofficial.workers.dev` (스케줄만 쓰고 fetch 는 수동 트리거 용도라 사람이 직접 방문할 일은 없음).
- 코드/스케줄 변경 시 재배포: `cd cron && npx wrangler deploy` (Pages 처럼 Git 연동 자동배포 아님 — 수동, `CRON_SECRET` 시크릿은 최초 1회만 설정하면 재배포해도 유지됨).
- **Durable Object `MarketClock`**(2026-10-01, `cron/wrangler.toml` 의 `[[durable_objects.bindings]]` + `[[migrations]] tag="v1" new_sqlite_classes`) — 매 분의 일이 여기서 돈다(§2 cron). 마이그레이션은 deploy 때 자동 적용된다. ⚠ 이미 적용된 `[[migrations]]` 블록은 고치거나 지우지 말 것(새 변경은 `v2` 블록을 **추가**) — 무료 플랜은 SQLite 백엔드 DO 만 된다. 로컬 `wrangler dev` 도 DO 를 띄운다(`env.CLOCK` 바인딩이 없으면 runTick 을 직접 돈다).
- 수동 재실행/점검: `curl -X POST https://ox64-liquidation-cron.erinwaveofficial.workers.dev/ -H "x-cron-secret: <값>"` → `{"sweep":{"rounds":4,"checked":N,"liquidated":M}}` (`checked`=이번에 훑은 유저 수, 마켓메이커는 결과를 반환하지 않고 그냥 실행만 됨). 이름은 `ox64-liquidation-cron` 이지만 하는 일은 강제청산만이 아니다(트리거 전체 sweep + 마켓메이커).
- 주기는 `cron/wrangler.toml` 의 `[triggers] crons`(현재 매 1분) — 트리거 sweep(강제청산·지정가·SL/TP·조건부)·OX 마켓메이커 봇(버스트) 둘 다 이 한 스케줄로 처리(§3 "봇 거래량", §4 "접속 여부와 무관하게 매 1분 자동 실행" 참고). ⚠ 스케줄/코드를 바꾸면 `cd cron && npx wrangler deploy` 로 수동 재배포해야 반영된다(Git 자동배포 아님). 로컬 검증은 `cd cron && npx wrangler dev` 뒤 `curl http://127.0.0.1:8787/cdn-cgi/handler/scheduled`(스케줄은 로컬에서 자동 발화 안 됨, 수동 트리거만) — 로컬 D1 은 `wrangler dev` 와 `wrangler d1 execute --local` 이 별도 프로세스로 뜬 채 겹치면 데이터가 안 보일 수 있으니(포트 점유), 테스트 전 `netstat`/`tasklist` 로 이전 `wrangler dev` 잔여 프로세스가 없는지 확인할 것.

## 6. 주의 / 함정

- **서버 권위 원칙**: 잔고/체결/손익/랭킹은 **절대 클라 값을 신뢰하지 않는다**. 새 거래 기능은 반드시 `functions/api/*` 에서 검증·계산. 프론트는 요청·표시만.
- **체결가는 서버가 fetch**: OrderPanel 은 가격을 안 보냄. 클라 price 를 받아 쓰면 조작 구멍이 됨(금지).
- **Lightweight Charts v4**: `addCandlestickSeries`. v5 는 `addSeries(...)`. 현재 v4 고정.
- **time = UTC seconds**: 바이낸스 ms → `/1000`.
- **바이낸스 지역차단**: 선물 WS 막힘 → 스팟 사용. 스팟마저 막히면 `data-api.binance.vision` 미러/프록시로 `services/` + `_shared.fetchPrice` 교체.
- **functions/ 타입**: 앱 `tsc -b`(src 전용)엔 안 잡힘. Cloudflare 도 타입체크 안 함. 수동 확인:
  `npx tsc --noEmit --strict --skipLibCheck --target es2022 --module esnext --moduleResolution bundler --lib es2022,dom functions/_shared.ts functions/_trading.ts functions/_middleware.ts functions/api/*.ts cron/index.ts`. WebCrypto 바이트 인자는 `bs()`(BufferSource 캐스팅)로 TS lib 마찰 회피.
- **로컬 검증(선택)**: `npm run build && npx wrangler d1 execute ox64 --local --file=./schema.sql && npx wrangler pages dev dist` 로 로컬 D1(miniflare)까지 띄워 실제 `/api/order` 호출로 지정가/SL/TP 라이프사이클을 curl 로 검증 가능(`.dev.vars` 에 `SESSION_SECRET` 아무 값이나 채우면 됨, `--local` 이라 prod DB 안 건드림). 매번 세션 시작 시 `--local` D1 은 비어있으니 참고.
- **favicon·앱 아이콘**(2026-12-21): 흰 로고(투명 바탕)는 안드로이드 홈 화면에서 흰 바탕 위 흰 로고가 돼 안 보였다 → 7×7 로고(원본 `src/resources/images/icon2_256.png` 와 같은 칸)를
  **어두운 바탕 #0B0D0F** 위에: `favicon.png`(256, 둥근 사각) · `icons/ox64-{192,512}.png`(둥근, any) · `icons/ox64-maskable-{192,512}.png`(꽉 찬 사각, 로고 ~52% — 안전 영역 80% 원 안)
  · `icons/ox64-180.png`(iOS apple-touch-icon). 칸 크기는 정수 px(192→16·512→42, 마스크 14·38). `manifest.webmanifest` = id·start_url·scope `/`, standalone(§11 앱 두 개).
  Vite public/ 은 해시 없이 dist 루트로 복사.
- **⚠ 워드마크 로고 = 인라인 SVG(`src/components/Logo.tsx`)**: 화면의 "ox64" 워드마크는 **15×3 픽셀 아트를 그대로 옮긴 SVG 컴포넌트**다. 예전엔 `src/resources/images/icon_256.png` 를 `import` 해 `<img className="h-9 w-9">` 로 그렸는데 세 가지가 겹쳐 흐릿했다: (1) 잉크는 225×45 인데 캔버스가 256×256 이라 **위아래 41% 가 투명 여백** → 실제 글자가 ~6px 높이로만 렌더, (2) **5:1 워드마크를 정사각형에 넣어** 비율이 찌그러짐, (3) 아트 1픽셀이 CSS 2.1px 같은 **비정수 배율**로 축소되며 브라우저 보간(블러). SVG 는 보간이 없고(`shape-rendering="crispEdges"`) `fill="currentColor"` 라 부모 `text-*` 색을 따라간다 — **흰색 PNG 가 라이트 테마에서 배경에 묻히던 문제도 함께 해결**. 크기는 `className` 으로 주되 **높이를 3의 배수**로(아트 1픽셀이 정수 px: 헤더 18px→6px/칸, 로그인 36px→12px/칸) 하고 **폭은 `w-auto`**(정사각형 금지). 로고 모양을 바꾸려면 `Logo.tsx` 의 `GRID` 문자열을 수정. 원본 PNG 는 favicon 용으로 남아있다(`public/favicon.png`). (index.html `<title>` 의 "ox64" 는 탭 제목이라 유지.)
- **API 500 진단**: `functions/_shared.safe()`(핸들러 예외→500+메시지) + `missingEnv()`(D1/SECRET 미설정을 한국어로 안내)로 감쌈. 클라(`api.ts req`)가 `error` 필드를 그대로 throw→Login 화면에 표시. "HTTP 500"만 뜨고 원인 불명이면 이 래핑이 빠진 것.
- **폰트 = Proxima Nova(전체)**: `public/fonts/*.ttf` + `index.css` `@font-face`(weight 300/400/600/800), body/tailwind sans+mono 모두 Proxima. **한글 글리프 없음** → 거래 화면은 로컬 Pretendard 서브셋, 그 뒤 Apple SD Gothic/Malgun 폴백을 유지한다. mono 도 Proxima라 숫자 정렬은 `font-variant-numeric: tabular-nums`.
- **수치 표기 = 세자리 콤마(`format.ts`)**: 가격은 `fmtPrice`(심볼 정밀도, `toLocaleString`), **수량/개수는 `fmtQty`**(콤마, 소수 최대 8자리·뒤 0 트림 — 예 1234567→"1,234,567"), **USDT 금액(잔고·손익·증거금·평가자산)은 `fmtUsd`**(콤마+소수 2자리). `fmtVol`(K/M/B)은 이제 공간이 좁은 차트 우측 축 티커 전용(레전드 거래량·호가창·포지션/주문 수량은 전부 콤마). 새 수치를 UI 에 추가할 땐 raw `toFixed`/원시 숫자 대신 이 헬퍼를 쓸 것(변동률 % 는 예외로 `toFixed`).
- **⚠ 아주 큰 값은 축약해서 보여준다(`fmtUsdShort`/`fmtQtyShort`)**: 이 사이트는 250배 레버리지 + 무한 조건부라 평가자산·수량이 **1e31 까지** 간다. 콤마 표기를 그대로 두면 폭이 정해진 칸(랭킹 행·헤더 평가자산·주문패널 정보란·호가창 수량)이 통째로 밀려 **다른 정보가 화면 밖으로 나간다**(실제 제보: 랭킹 1위 행에서 VIP 뱃지·순위가 사라짐). 규칙: 정수부가 `maxIntDigits`(랭킹/포지션 12, 좁은 칸 9)를 넘으면 한국식 단위(만/억/조/경/해/자/양)로 **반올림** 축약하고, 양(1e28)으로도 4자리를 넘으면 지수 표기(`5.00e+33`)로 떨어진다. **축약한 자리엔 반드시 `title` 로 전체값(`fmtUsd`/`fmtQty`)을 붙일 것** — 축약만 있으면 정확한 값을 확인할 방법이 없어진다. `fmtKor` 과의 차이: 그쪽은 VIP 기준선 표시용이라 **내림**(999,999 를 "100만"으로 올려 보이면 안 됨), 이쪽은 "대략 얼마인지"라 반올림. **⚠ 가격도 예외가 아니다(`fmtPriceShort`, 2026-09-03)** — **청산가**가 대표적이다(숏은 `진입가 + 평가자산/수량` 이라 잔고가 크고 수량이 작으면 1e20 을 예사로 넘는다). 포지션 표의 현재가·진입가·청산가·SL/TP·미체결 지정가·조건부 트리거가·주문내역 가격, 헤더 현재가, 차트 레전드 OHLC·거래량, 호가창 가격이 전부 이 규칙을 탄다. **⚠ 축약만으로는 부족하다** — 옆 칸이 밀리지 않게 금액 칸엔 `shrink-0`, 이름처럼 늘어나는 칸엔 `min-w-0`+`truncate` 를 같이 줄 것. 수량 입력칸처럼 **글자 수로 폭을 계산하는 곳은 상한을 둔다**(`PositionsPanel` 청산 수량 = 20ch — 1e30 이면 자릿수가 31 이라 입력칸 하나가 패널을 밀어낸다).
- **반응형** — `useIsDesktop()`으로 `App.tsx`의 모바일 세로 스크롤과 PC 2열 그리드를 나눈다. `trading.css`의 모바일 조건도 함께 맞춘다. `MobileNav.tsx`는 차트·호가·주문·포지션의 기존 패널로 스크롤한다. 하단 거래 바는 같은 `OrderPanel`에서 포털로 그려 단축키 리스너와 주문 입력을 한 벌만 유지한다.
- **DB 확인/수정**: 이제 서버 D1. `npx wrangler d1 execute ox64 --remote --command "SELECT name,balance FROM users"`. 잔고 리셋 등도 SQL 로. (구 `window.db`/DevTools IndexedDB 방식은 폐기 — 클라 조작 방지가 목적.)
- **인터벌→초 매핑 이중 관리**: `src/symbols.ts INTERVAL_GROUPS` 와 `functions/_shared.ts intervalSecFromCode`(OX 캔들 버킷팅용) 가 같은 값을 각자 보관한다(functions/ 는 src/ import 불가). 인터벌 코드를 추가/변경하면 두 곳 다 갱신할 것.
- **⚠ 시장가가 지정가로 걸리던 버그**: 차트/호가창 클릭(`setChartClickPrice`)이 예전엔 `OrderPanel` 을 무조건 지정가 탭으로 전환했다 — 시장가로 주문하려다 무심코 차트를 클릭하면 시장가 주문이 지정가로 걸렸다. 수정: 클릭은 **이미 지정가 탭일 때만** 지정가 입력을 채운다(시장가 탭에서의 클릭은 조회일 뿐 주문 유형을 안 바꿈). 지정가로 클릭 배치하려면 먼저 지정가 탭 선택.
- **⚠ 클릭 가격을 받는 칸은 항상 하나(`useMarketStore.priceTarget`)**: 클릭 가격을 쓰는 입력칸이 둘(주문패널 지정가 / 포지션의 청산 지정가)이라, 각 칸이 `chartClickNonce` 를 그냥 구독하면 **한 번 클릭에 둘 다 바뀐다**. 그래서 입력칸이 **포커스될 때 자기를 타깃으로 등록**(`''` / `close:<positionId>`)하고, 클릭 효과는 자기가 타깃일 때만 값을 받는다 — 차트를 클릭하는 순간 포커스가 풀리므로 `document.activeElement` 로는 판단할 수 없어 상태로 기억해야 한다. 대상 포지션이 사라지면(청산) 타깃을 `''` 로 되돌린다(안 그러면 청산 직후 첫 클릭이 사라진 칸으로 향해 삼켜짐). 청산 지정가 칸은 **현재 차트 심볼과 포지션 심볼이 같을 때만** 값을 받는다(BTC 차트 클릭이 OX 포지션 청산가로 들어가는 사고 방지).
- **⚠⚠ 체결내역의 매수/매도 라벨(색)은 "그 체결이 어느 방향으로 가격을 움직였나"에서 나온다(tick rule, 2026-08-19)**: 실제 시장에서 taker 매수는 매도호가를 들어올리며 체결되므로 **직전 체결보다 비싸게 찍힌 체결 = 매수(초록), 싸게 찍힌 것 = 매도(빨강)** 이고, 같은 가격(zero-tick)이면 **직전 라벨을 이어받는다**(표준 Lee-Ready 분류). 예전엔 봇이 라벨을 `Math.random() < buyProb` 로 **가격과 완전히 독립적으로** 뽑아서 실측 9.4만 건 중 **상승틱의 38.9% 가 빨강, 하락틱의 43.1% 가 초록**으로 찍혔다 — 가격은 오르는데 테이프는 빨강이라 "색이 반대다 / 메이커 기준으로 찍힌다"로 읽혔다(제보). 지금은 `simulateTick` 이 인쇄 가격에서 라벨을 뽑고(검증: 불일치 **0%**, 동가 계승 14.9%), 국면별 taker 편향(`nextMarketState.buyProb`)은 **동가 처리에만** 남는다 — 국면 쏠림은 가격 경로(`ret`)에 이미 들어있어 라벨 분포로 그대로 드러난다(틱 상승 구간 매수라벨 67.9% / 하락 구간 29.5%). **체결을 새로 찍는 코드를 추가할 땐 라벨을 임의로 정하지 말고 가격 방향에서 파생시킬 것.**
- **⚠ 유저 주문의 라벨은 "누가 덮쳤나"(`Aggressor`)로 갈린다**: 시장가·제출 즉시 체결되는 marketable 지정가는 유저가 taker 라 **유저 방향 그대로**(롱 진입=매수) 찍히지만, **이미 걸려 있던**(resting) 유저 지정가가 봇 재호가에 채워지면 taker 는 봇이므로 **유저 방향의 반대**로 찍힌다(내 매수 지정가가 시장가 매도에 채워지면 거래소 테이프에도 '매도'로 뜬다). `matchLimitPendingAgainstBook`/`matchReduceOnlyOxPending`/`closePositionAgainstBook` 의 `aggressor` 인자로 전달하며 **`sweepRestingOxPendings`(재호가 직후)와 `runTriggers`(폴링/cron)에서만 `'bot'`** 이다(order.ts 제출 경로는 기본값 `'user'`). ⚠ **뒤집히는 건 라벨뿐** — buyer/seller·포지션·잔고·수수료는 유저가 실제로 사고판 방향(`userSide`)을 쓴다(예전 코드가 `tapeSide` 로 buyer/seller 를 정하고 있어서, 라벨을 뒤집을 때 상대방까지 바뀌지 않도록 분리했다).
- **⚠ 호가창·체결 표시 개수는 유저 설정이고, 상한이 네 곳에 걸쳐 있다**: 클라가 그리는 행 수는 `useChartStore.bookRows`(설정 모달, 5~50, 기본 10 = 예전 `max-h-40` 과 같은 높이)이고 그 위에 **공급 상한**이 얹힌다 — ①`loadSpotMarket()` 의 `BOOK_LIMIT`(50, 가상 코인 호가 단계) ②`mergeRecentTrades(..., 50)`(가상 코인 체결 — ⚠ **이 50 은 봇 체결에만 건다**. 유저 체결(최근 3분, 최대 30)은 먼저 싣는다: 봇 한 틱이 몰리면 프린트를 40건까지 찍어서, 합쳐서 상위 50건만 남기면 **내 시장가 20줄 중 뒤쪽이 통째로 잘렸다**(제보 "20건인데 10건만 나온다"). 게다가 클라는 새 체결을 시각으로만 식별하므로(`t.time > lastAt`) 한 번 잘린 줄은 다음 폴링에 다시 실려도 **영영 화면에 안 나온다**. 둘 다 상태 행의 JSON 이라 몇 건을 실어도 D1 읽기·쓰기는 0 증가다) ③`useMarketStore.MAX_TRADES`(400, 클라가 보관하는 체결 테이프 — 체결 필터를 세게 걸어도 목록이 비지 않게 크게 잡는다) ④**실제 코인은 바이낸스 부분 호가 스트림이 5/10/20 단계만 지원**해서 `orderbookStream(symbol, 20)` 의 20 이 물리적 상한이다(설정을 50 으로 해도 20 줄까지만 찬다 — 설정 모달에 그렇게 적어뒀다). 예전엔 서버 15 / 클라 8 고정이라 스프레드에서 먼 곳에 큰 지정가(벽)를 걸면 그 주문이 화면에서 통째로 안 보였다. **`BOOK_ROWS_MAX` 를 올릴 땐 ①② 를 같이 올릴 것**(③ 은 이미 400 이라 여유가 있다).
- **⚠ 격자 스냅 부동소수 함정(가격이 한 틱 밀리는 버그)**: `Math.floor(price / step) * step` 은 **정확히 격자 위에 있는 가격을 한 칸 아래로 떨어뜨린다** — `1.45/0.0001 = 14499.999999999998`, `2.3/0.01 = 229.99999999999997` 이라 floor 가 한 칸 작은 정수를 준다. 그래서 유저가 1.45 에 건 주문이 호가창에 1.4499 로 표시됐다("분명 1.1 에 올렸는데 미세하게 다르게 올라간다"던 버그). 격자 연산은 **나눈 값이 정수에서 1e-9 이내면 그 정수로 간주**하고(`OrderBook.snapToGrid` / `spot.ts humanQuotePrice`) 곱한 뒤 `toFixed` 로 자릿수를 정리할 것.
- **⚠ 캔들 조회는 마켓메이커를 굴리지 않는다**: `/api/spot?candles=1` 은 차트가 읽어가는 조회일 뿐이라 봇 틱을 돌리지 않는다(시장 클럭은 호가창 폴링 `useSpotPoll` 만 담당). 가상 코인이 둘이 된 뒤 **심볼 드롭다운이 코인마다 24h 변동률용 캔들을 5초 주기로 긁으므로**(`SymbolSelect`), 예전처럼 두면 드롭다운을 열어둔 것만으로 코인 수 × 요청 수만큼 봇이 돌아간다 — 코인 수에 비례해 늘어나는 바로 그 낭비다.
- **⚠ 봇 실패를 조용히 삼키지 말 것**: `/api/spot` 의 `runMarketMaker` 호출은 실패해도 유저 요청을 막지 않게 try/catch 로 감싸는데, 예전엔 **완전히 무시**해서 봇이 죽어도 화면상 멀쩡해 보였다(로컬에서 `spot_bot_state` 컬럼 마이그레이션 누락으로 배치가 통째로 롤백되는데 옛 호가가 남아 정상처럼 보임 → 원인 찾는 데 한참 걸림). 지금은 `console.error` 로 남긴다(`wrangler tail` 로 확인).
- **⚠⚠⚠ D1 예산 — 새 기능을 얹기 전에 여기부터 볼 것. 실제로 돈이 청구된 적이 있다.**
  **2026-08-01 사건: 7월분 청구서 $47** — 전액 **D1 Rows Written 초과분**($1/100만 행, 5,000만 행 포함).
  즉 7월에 **9,700만 행**을 썼다. 7/24 에 포함분을 다 쓰고 그때부터 하루 $5~9(=500~900만 행/일)씩 붙었다.
  **⚠⚠ 2026-08-14 부터 이 사이트는 Workers *Free* 플랜을 목표로 운영한다.** 그래서 판단 기준이 완전히
  바뀌었다 — Paid 는 한도를 넘기면 **돈이 더 나갈 뿐** 서비스는 돌지만, **Free 는 넘기는 순간 그 종류의
  작업이 실패한다**("further operations of that type will fail with an error"). 즉 쓰기 한도를 넘기면
  봇이 아니라 **거래 자체가 멈춘다**. 한도도 훨씬 빡빡하고, **행 수만이 아니라 요청 수·CPU·invocation당
  쿼리 수까지** 걸린다:
  | 한도 | 값(Free) | 현재(2026-11~12 운영 실측) |
  | --- | --- | --- |
  | 일 rows written | **10만/일** | 평균 1.3만/일(12월), 최대 **5.5만**(11/21) |
  | 일 rows read | **500만/일** | 평균 14만/일, 최대 39만 |
  | **Worker invocation 1회당 D1 쿼리** | **1,000**(실측 = 2027-01 문서, batch 하나 = 1회 — 아래의 50 은 옛 문서) | cron 봇 요청 ≈ 코인 수 + 1 · 트리거 요청 ≈ 5~45 |
  | 요청 수(Pages Functions 포함) | **10만/일** | 평균 5,500/일, 최대 1.4만 |
  | CPU / invocation | **10 ms** ⚠ Paid 는 30초 | ⚠ **실제로 닿은 벽**(아래 2026-10-01) — `wrangler tail` 의 `cpuTime` |
  | DB당 최대 크기 | **500 MB** ⚠ Paid 는 10GB | 81 MB(2027-01-01) |
  - **⚠⚠ 지연의 주인 = DB 왕복 횟수(2026-11-20 "전부 청산이 안 먹힌다" · 2026-12-09 "호가·체결이 2~3초 주기" 조사).** D1 primary 는 **서울(ICN)** 에 있고(`wrangler d1 execute … --json`
    의 `meta.served_by_colo`), 함수는 유저가 접속한 엣지에서 돈다 — 무료 플랜의 한국 트래픽은 홍콩·도쿄·싱가포르·미국 서부 엣지로 가는 일이 흔해 **왕복
    한 번이 50~200ms** 다(실측: HKG 엣지 51ms, 로컬 0.5ms. 2026-12-09 엔 한국 요청이 SIN 으로 가 함수 소요 p50 0.28 → 1.04초 — CPU 는 그대로 4~6ms,
    한도 초과 아님. Smart Placement 는 켜져 있지만 `cf-placement: local-…` = 옮기지 않는다 — 기대지 말 것). 그래서 가상 코인 시장가 한 건이 DB 를 15~16번 **차례로** 오가 운영에서 ~2.7초였다.
    지금은 각 단계의 읽기를 **batch 하나**로 묶고, 서로 기다릴 필요 없는 단계끼리는 batch 를 합친다 = **통합 폴링 2번**(읽기 전부를 봇 상태 행과 한
    batch — `runMarketMakerWith(extra)` + 봇 커밋, 대기 지정가·조건부·SL/TP 가 있는 계정은 3번) · **가상 코인 시장가 진입·청산 2번**(체결 준비 읽기를 트리거
    점검 batch 에 — `scanTriggers(…, { extra })` → `TriggerScan.extra` → `FillIO.pre`, 응답용 읽기는 체결 batch 끝에 — `FillIO.tail`/`stateReadStmts`) ·
    대기 지정가 2~3번(`limitReadStmts`) — 예전 15~16번 · 5번. 규칙 셋: ①미리 읽은 걸 써도 되나는 **"쓸 수가 없었음"으로** 판정한다(`TriggerScan.extra`
    = 평가가 쓸 수 있는 게 없었고(대기·조건부·SL/TP 없음, 강제청산 없음) 바깥 시세도 안 기다렸을 때만 · `MarketTick.tablesFresh`/`accountFresh`) —
    쓰기 지점마다 플래그를 세우는 방식은 새 기능에서 한 곳만 빠뜨려도 조용히 낡는다. 못 믿으면 그 부분만 다시 읽는다 ②쓰기 batch 끝의 읽기는 **모든
    가드 뒤에**, 늘 있는 테이블만(그 SELECT 가 실패하면 쓰기까지 되돌려진다) ③미리 읽은 값이 다른 요청 때문에 낡아도 돈은 체결 batch 의 가드(선점·
    잔고)가 실제 값으로 지킨다 — 사다리만 best-effort(예전과 같다). 트리거 점검이 읽은 포지션·기준가는 주문 경로가 그대로 쓴다(`scan.fresh` 가 null 이면 다시 읽는다), 강제청산
    판정도 그 batch 의 잔고를 쓴다(청산 batch 의 잔고 가드가 그대로 지킨다). **새 경로에 `await env.DB…first()` 를 줄줄이 늘어놓지 말 것** —
    서로 결과가 필요 없는 읽기는 한 batch 로(batch 는 호출 1회로 센다 — 아래 실측). 계측: 로컬 `_middleware.ts` 에서 env.DB 를 감싸 호출 순서를
    응답 헤더로 찍어 보면 된다(커밋 금지).
  - **⚠⚠ 2026-11-20 운영 실측(임시 측정 워커, 지금은 삭제) — 아래 "50·문장마다"는 그 전의 믿음이다.** `SELECT 1` 로 잰 결과:
    ① 호출 하나의 한도는 **D1 호출 1,000회**(1,000번째에 "Too many API requests by single Worker invocation" — 워커·DO 똑같이, 이 계정은
    무료 플랜인데도 문서의 무료 50 이 아니었다) ② **`batch()` 하나 = 1회**(문장 10개짜리 batch 200번이 통과 — D1 문서도 "a db.batch() call
    counts as a single query against it") ③ **DO 요청마다 따로**(워커 600회 + DO 요청 600회 × 2 = 전부 통과). 그래도 예산(`FillBudget`·
    `CRON_FILL_Q`)은 문서의 50·문장 단위 어림 그대로 둔다 — 한도가 문서대로 적용되는 날에도 안 터지게(여유가 남는 쪽의 오차다).
    다시 재려면: DO 하나 + `SELECT 1` 루프를 가진 워커를 잠깐 배포해 n 을 늘려 본다(쓰기 0).
  - (2026-08 의 믿음) **invocation당 쿼리 50 이 새로 생긴 진짜 벽이다.** `DB.batch([...])` 는 **문장 하나하나가 1쿼리로**
    계산되고, 바인딩 호출도 subrequest 한도(50)에 함께 잡힌다. 전환 전 cron 1회가 ~400쿼리였던 이유는
    "틱마다 D1 을 왕복"했기 때문이고, 그래서 봇을 **메모리 시뮬 + 단일 커밋**으로 바꾼 것이 이번 전환의
    핵심이다(§ spot.ts runBotTicks). **새 경로를 추가할 땐 "이 요청이 D1 문장을 몇 개 쓰는가"를 먼저 셀 것.**
    **⚠⚠ 그리고 이 벽은 봇 경로가 아니라 "체결 한 방"에서 먼저 닿았다(2026-09-08).** 그때 OX 시장가 한 건은
    `31 + 프린트 줄 수` 쿼리였다(20줄이면 51) — 보유 심볼 하나당 외부 시세 fetch 가 **같은 50 예산에서** 더
    빠져 "가끔" 넘었다. 지금은 프린트가 테이프 UPDATE 한 문장이라(§4) ~32 로 고정이다. 규칙:
    **한 요청이 만드는 문장 수는 주문 크기·보유 심볼 수와 무관하게 상수여야 한다**:
    · 항목 수만큼 문장을 만드는 자리는 한 문장으로 묶는다(다중행 INSERT, 또는 JSON 칸에 이어 붙이기 — §4 유저 프린트).
    · 같은 행을 두 번 읽지 않는다 — 이 경로에서도 `users`(잔고+요율)를 한 번에, OX 기준가는 트리거
      평가가 이미 읽은 `marks` 를 재사용한다.
    · **루프 안에서 체결 batch 를 부르는 자리는 반드시 상한을 둔다** — `sweepRestingOxPendings` 는
      크로스된 대기 지정가가 여러 개면 한 요청에서 체결 batch 를 그 수만큼 돌려 `/api/state?tick=` 을
      통째로 500 으로 만들 수 있었다(`MAX_SWEEP_FILLS`=1 실제 체결, 첫 체결 우선. 나머지는 다음 틱 ≈1초 뒤).
      트리거 평가 쪽은 체결 몫(§4 `FillBudget`)이 같은 역할을 한다.
    ⚠ 예전엔 이 한도를 넘겨 batch 가 던져지면 **그 앞의 단독 잔고 차감은 이미 커밋돼** 증거금만 빠지고 포지션이 안
    생겼다. 2026-10-01 부터 차감·선점은 가드 문장으로 같은 batch 안에 있어(§4 돈 쓰기 규칙) 한도 초과는 "그 주문이 실패"
    로 끝난다 — 그래도 요청이 500 이 되므로 문장 수를 세는 걸 게을리하지 말 것.
  - **⚠⚠⚠ CPU 10ms 가 실제로 터졌다(2026-10-01).** cron 이 매 실행 `exceededCpu`(cpuTime 10)로 강제 종료돼, 끊기기 전에
    커밋된 것만 남았다 → 뒤에 도는 **EW 1분봉이 하루 수십 번 4~30분씩 비고**, 맨 끝의 **트리거 sweep(접속 안 한 유저의
    강제청산·SL/TP·조건부)이 거의 매번 증발**했다. Cloudflare 는 "가끔 넘는 건 봐주고 계속 넘으면 끊는다"라 공백이 몰려서
    나온다. prod 실측(임시 측정 워커):
    | 작업 | CPU |
    | --- | --- |
    | **D1 호출 1회**(순차 20회 = 9ms) | **~0.45ms** |
    | 같은 20문장을 `DB.batch` 1회로 | 0~2ms |
    | 봇 상태 행(40KB) 읽기 1회 | ~1.5ms |
    | 봇 2페어 × 12틱 순수 계산(개선 후) | 5~11ms(로컬 콜드의 2~4배) |
    규칙: ①**읽기는 batch 로 묶는다**(cron 은 봇 읽기 1회 + 페어별 커밋 + sweep 읽기 1회) ②루프 안 D1 왕복 금지 — 유저마다
    읽던 잔고는 batch 로 미리 읽어 **할 일 없는 유저를 거르는 데만** 쓰고, 되돌릴 수 없는 강제청산은 여전히 새로 읽어 판정
    (`bankruptWallets` 한 식 공유) ③버스트 중간 틱은 사다리 생략·테이프 문자열 처리(§4 가상 코인) ④바꾼 뒤엔 반드시
    `npx wrangler tail ox64-liquidation-cron --format json` 으로 `outcome`/`cpuTime` 확인. **⚠⚠ 그래도 scheduled invocation 하나로는
    10~14ms 였다**(콜드 isolate 의 봇 코드 첫 컴파일이 틱 수와 거의 무관하게 대부분 — 로컬 실측 틱 1개든 12개든 ~4ms).
    그래서 **일을 cron 워커 안의 Durable Object(`MarketClock`)로 옮겼다** — DO 요청은 CPU 를 호출자와 따로 계산하고
    한도가 요청당 30초다(DO 한도표; prod 실측: DO 안에서 70~120ms 를 연속 13회 써도 정상, 호출자 CPU 0~2ms). cron 은
    깨우기만 한다. ⚠ 다른 탈출구는 막혀 있었다: 서비스 바인딩은 호출 체인 CPU 를 **합산**하고(요금 문서), cron 트리거를
    같은 주기의 다른 표기로 늘리면(`*/1`, `0-59`) 등록은 되지만 5분 동안 한 번도 발동하지 않았다. 참고로 일반 HTTP 요청은
    100ms 를 25회 연속 써도 끊기지 않았다 — **엄격한 건 scheduled 쪽**이다(그렇다고 Pages Functions 에 기대지 말 것,
    문서상 한도는 같은 10ms 다).
  - **⚠ 실사용 천장은 "동시 접속자"가 아니라 "하루 총 시청 시간(user-hour)"이다.** 폴링 3개가 각자
    요청을 보내므로 **OX 화면 1인 = 시간당 8,640요청**(호가 1s=3,600 + 캔들 1s=3,600 + state 2.5s=1,440,
    탭 숨기면 전부 정지)이고, 읽기는 인터벌에 따라 시간당 23만~48만 행이다(캔들 롤업 배수 때문 —
    아래 표). ⚠⚠ 롤업 인터벌(30m ← 1m 30개, 1M ← 1d 30개)은 원본 행이 배수로 든다(2026-10-01 전: 30m 차트 1초 폴링 = 90행 → 한 사람이
    14시간 켜 두면 하루 읽기 한도). 지금은 ①폴링이 평소 **진행 중 봉 1개만** 요청 ②서버가 **목표 봉 구간만** 읽음(`bucket >= 구간 시작`)
    ③요청당 원본 행 **상한 3,000**(`spot.ts SRC_ROW_CAP` — 넘는 만큼 목표 봉 수를 줄이고, 과거 페이지는 `more` 로 "더 있음"을 알린다;
    회원가입만 하면 누구나 봉 1000개 요청 170번으로 하루 한도를 끝낼 수 있던 구멍). 그래서 실제 한계는:
    | 상황 | 시간당 요청 | 시간당 읽기 | 하루 한계(먼저 닿는 쪽) |
    | --- | --- | --- | --- |
    | 실제 코인 화면(state 폴링만) | 1,440 | 2.2만 | **68 user-hour** (요청) |
    | OX 화면(통합 폴링, 인터벌 무관) | 3,600 | 4.8만 | **27 user-hour** (요청) |
    측정치(2026-08-14, prod): 통합 틱 1회 ≈ **8행**(호가 3 + 봇 틱 3 + 캔들 2), 계정 상태를 실은 틱은
    **+16행**(트리거 평가 7 + loadState 9). cron 은 분당 ~27행(하루 3.9만).
    여기까지 오는 데 쓴 수단은 전부 **"같은 걸 반복해서 다시 읽거나 다시 쓰지 않는다"** 는 한 가지
    원칙이다: ①**폴링 3개를 하나로**(요청 8,640→3,600/시간) ②**주문내역 증분**(`ordersSince` — 매번
    같은 50행을 다시 읽던 것을 0~1행으로) ③**체결내역 시간 범위**(항상 30행 → 평상시 1행)
    ④**봇 선점 쓰기 제거**(같은 행을 1초에 두 번 쓰던 것을 한 번으로, 아래) ⑤**계량기 조회를 오늘
    한 행만**(달 전체 SUM → PK 조회) ⑥**액션 응답도 주문 증분**(②를 폴링에만 적용했던 누락).
    **다음 카드**: 폴링 주기(1초)를 늘리는 것 — 요청·읽기·쓰기가 그대로 비례해 줄지만 체결 체감이 느려진다.
  - **⚠ 2026-08-20 다이어트 — "같은 행을 두 번 쓰지 않는다"**(실측 기반, `npx wrangler d1 insights`).
    전환 직후 측정치는 쓰기 25,249행/일(상위 5쿼리) · 읽기 399,000행/일(상위 5쿼리)였고, 그 안에서
    **아무 기능도 하지 않는 몫**을 넷 찾아 걷어냈다:
    | 항목 | 실측(전) | 후 | 근거 |
    | --- | --- | --- | --- |
    | 봇 틱 **선점(claim) UPDATE** | 쓰기 4,688/일 (쓰기의 19%) | **0** | 커밋의 `last_run` 가드가 선점을 겸한다 |
    | 체결내역 조회 창 1시간 | 읽기 162,890/일 (읽기의 41%) | ~13,000 | 3분. 상위 50건은 어차피 최근 11초 안 |
    | 계량기 `day LIKE '2026-08%'` | 읽기 19,856/일 | ~1,030 | 월 누적은 차단 판정에 안 쓴다(표시용) |
    | 액션 응답의 주문 50행 | 읽기 37,950/일 | ~2,000 | 폴링만 증분이었고 액션은 누락돼 있었다 |
    합계 **쓰기 −19% · 읽기 −55%**(≈ 쓰기 3만/일 = 무료 한도의 30%, 읽기 20만/일 = 4%).
    - **④ 봇 선점 제거가 왜 안전한가**: 틱 계산(`simulateTick`)은 순수 함수라 **쓰기 직전에 판정해도
      똑같이 막힌다**. 겹친 요청들이 각자 계산하고 먼저 커밋한 쪽만 `WHERE id=? AND last_run=?` 를
      통과한다(진 쪽은 0행 → 그 틱을 폐기하고 **가격 경로도 빈 배열로 반환** — 커밋 안 된 가격으로
      트리거를 판정하면 존재한 적 없는 딥으로 스탑이 걸린다). ⚠ **같은 가드를 닫힌 캔들 flush 에도
      걸어야 한다** — D1 batch 는 0행 UPDATE 를 실패로 안 보므로(§4) 가드가 커밋에만 있으면 진 쪽의
      캔들만 반영돼 그 봉의 거래량이 부푼다(volume 은 합이라 멱등이 아니고 1h/1d 는 영구히 남는다).
      덤으로 **계량 단가가 정확해졌다** — 선점 1행은 `ROWS_PER_BOT_COMMIT`(1)에 안 잡혀 있었다.
    - **일부러 안 한 것 둘**(다음에 "최적화" 하려다 사고 나기 쉬운 지점이라 남긴다):
      · **유저 체결의 캔들 upsert(3행/체결 ≈ 3,100행/일)를 봇 `live_json` 으로 접기** — 봇 커밋과
        같은 칸을 쓰게 되어 **체결 사이에 낀 봇 틱이 서로를 덮어쓴다**(현재 봉의 거래량이 조용히
        사라지고 자기 복구도 안 된다). 3%를 아끼려고 시장 데이터를 틀리게 만드는 거래다.
      · **`idx_fee_ledger_user` 제거(1,000행/일)** — 이 인덱스는 2026-08-14 에 "원장을 user_id 로
        뽑을 때 쓴다"며 **의도적으로 하나만 남긴 것**이다. 지우려면 원장 자체를 지울지부터 결정할 것
        (읽는 코드는 지금도 없다 — 총액은 `users.total_fees`).
  - **⚠ 2026-08-26 다이어트 3차 — "같은 걸 한 요청 안에서 세 번 읽지 않는다"**(읽기·쿼리 절감, 쓰기 불변).
    2차가 "같은 행을 두 번 쓰지 않는다"였다면 이번은 그 읽기판이다. `?tick=` 요청 하나가 같은 데이터를
    반복해서 읽고 있었다:
    | 중복 | 전 | 후 |
    | --- | --- | --- |
    | `pending_orders WHERE symbol=?` | **3회**(봇 벽 판정 GROUP BY · sweep · 호가창 GROUP BY) | **1회** |
    | `spot_bot_state` 상태 행 | **2회**(`runMarketMaker` · `loadSpotMarket`) | **1회** |
    | 대기 주문이 없을 때의 sweep 조회 | 매 커밋 1회 | **0회**(위 조회가 "없다"를 이미 알려준다) |
    수단은 `TickCtx`(§ spot.ts) — `runMarketMaker` 가 **자기가 읽은 것을 반환**하고 `loadSpotMarket` 이
    그걸 받아 쓴다. 집계(GROUP BY)를 SQL 에서 메모리로 옮겨도 **읽는 행 수는 같다**(SQLite 는 집계하려고
    어차피 그 행들을 다 훑는다) — 순수하게 쿼리 3개와 스캔 2번이 사라진다. 게이트에 막힌 폴링(가장 흔한
    경로)도 이제 **상태 행 하나로 호가창까지 그린다**.
    ⚠ **`null` 은 "모른다"는 뜻이고 받는 쪽이 그때만 읽는다.** 봇 커밋이 경합에서 졌거나 sweep 이 실제로
    체결을 냈으면 손에 든 사다리·대기목록은 이미 낡았으므로 **반드시 `null` 로 되돌려야 한다** — 안 그러면
    이미 체결된 물량이 호가창에 1초 더 남는다(로컬 검증에서 이 경로가 실제로 타는 걸 확인했다).
  - **⚠ 2026-09-02 다이어트 4차 — 같은 행을 세 번 읽지 않는다(3차의 마무리)**. 3차에서 `?tick=` 요청의
    사다리·테이프·대기주문 중복을 `TickCtx` 로 걷어냈는데, **같은 상태 행을 읽는 나머지 둘**과 계정
    데이터 쪽이 남아 있었다:
    | 중복 | 전 | 후 |
    | --- | --- | --- |
    | `spot_bot_state` (한 `?tick=` 요청 안에서) | **3회**(봇 틱 · `loadSpotCandles` 의 live_json · `fetchPrice` 의 ref_price) | **1회** |
    | `positions`·`pending_orders`·`conditional_orders` (한 `/api/state` 요청 안에서) | **각 2회**(트리거 평가 · loadState) | **각 1회**(평가가 아무것도 못 바꿨을 때) |
    수단은 3차와 같다 — **먼저 읽은 쪽이 자기가 읽은 것을 넘겨준다**. `TickCtx` 에 `live`(진행 중 캔들
    버킷)와 `ref`(이 틱 뒤 기준가)를 실어 `loadSpotCandles`/`fetchPrices(…, seed)` 가 받아 쓰고,
    `scanTriggers`(구 `checkTriggers` 의 본체)가 평가에 쓴 스냅샷을 `loadState` 에 넘긴다.
    - ⚠ **스냅샷 재사용 판정은 "뭘 썼는지 추적"이 아니라 "쓸 수가 없었음"으로** 한다. 쓰기 지점마다
      플래그를 세우는 방식은 새 트리거 기능을 추가할 때 한 곳만 빠뜨려도 응답이 조용히 한 폴링 낡는다.
      대기 지정가도 조건부도 SL/TP 도 없으면 `runTriggers` 가 실행할 수 있는 쓰기는 강제청산뿐이고
      그건 반환값으로 안다 → 그때만 재사용하고, 뭔가 걸어둔 유저는 예전처럼 다시 읽는다(무회귀).
    - ⚠ 재사용 스냅샷은 `ORDER BY` 없이 읽힌 것이라 **loadState 가 메모리에서 정렬**한다(클라는 서버가
      준 순서를 그대로 그린다 — 안 맞추면 목록 순서가 폴링마다 들쭉날쭉해진다).
    - ⚠ `ref` 는 sweep 이 체결을 냈으면 **버린다**(그 체결이 기준가를 옮겼다). 반면 `live` 는 그대로
      유효하다 — 유저 체결은 `spot_candles` 에 직접 쓰지 이 칸을 건드리지 않는다.
    - 덤: `markPrices` 에 OX 기준가가 항상 실려, OX 포지션이 없어도 클라가 그 가격을 바로 갖는다.
  - **⚠ 2026-11-20 다이어트 5차 — "아무도 없을 때 드는 값"을 1/3 로**(쓰기 절감, 가상 코인을 더 늘릴 수 있나 검토하다가). 그때 한 달 실측은
    쓰기 하루 9,500~21,000행(한도의 10~21%) · 읽기 7~21만(1~4%) · 요청 2~10천(2~10%) · DB 54MB(한도 500MB)였고, 그중
    **하루 ~9,600행은 아무도 접속하지 않아도 나가는 값**(= 그 달 가장 조용한 날들의 총계)이었다. 코인 하나당 하루 4,800행:
    | 몫 | 전(행/일/코인) | 후 | 수단 |
    | --- | --- | --- | --- |
    | 닫힌 1분봉 INSERT(행 1 + PK 인덱스 1) | 2,880 | **48** | 한 시간치를 한 행으로(`spot_candle_packs`, §4 가상 코인) |
    | 봇 상태 커밋(분마다 1행) | 1,440 | 1,440 | 남은 바닥 — 시장이 분마다 한 번은 움직여야 한다 |
    | 봇 수수료·계량기 정산(3행 × 하루 144번) | 432 | **36** | 정산 주기를 120틱 → "쌓인 행 240 또는 1,440틱"(`BOT_ACCRUAL_ROWS/TICKS`) |
    | 1h·1d 봉 | 50 | 50 | 그대로 |
    합계 **4,800 → ~1,575행/일/코인**(2코인 9,600 → 3,150). 읽기도 준다(1분봉 500개 = 500행 → 9행). DB 는 봉당 ~150B → ~75B.
    prod 실측(배포 직후, 분 단위 분석): 아무도 없는 분의 쓰기 **6행·4문장 → 2행·2문장**.
    - **코인 수를 실제로 막는 것**(쓰기가 아니다): ①~~cron 실행 하나의 D1 쿼리 50~~ — 같은 날 cron 을 DO 요청 둘(봇/트리거)로 나눴고
      실측 한도도 1,000·batch=1 이라(위) 더는 벽이 아니다 ②**DB 500MB** —
      1분봉이 DB 의 거의 전부다(코인당 월 ~3MB, 묶기 전 6.5MB) ③**시청 시간** — 보고 있는 코인은 초당 1행(시간당 3,600)이고 이건
      코인 수와 무관하지만, 코인이 많을수록 시청자가 흩어져 같은 커밋을 나눠 쓰지 못한다. 유휴 코인 하나 = 시청 0.44시간/일.
    - **일부러 안 한 것**: · 유휴 코인의 cron 을 2~5분에 한 번으로(커밋 1,440 → 288) — 버스트의 체결은 전부 "지금" 시각에 찍히므로
      (과거로 소급하면 마감된 봉이 변한다) 건너뛴 분의 1분봉이 통째로 빈다. · `spot_candles` 를 `WITHOUT ROWID` 로(INSERT 2행 → 1행) —
      34만 행을 옮겨 써야 해서 그 자체가 나흘치 쓰기다. · 보는 사람의 초당 커밋 줄이기 — 상태를 D1 밖(DO 메모리)에 둬야 하고 유저 체결의
      가드(전부 D1 한 batch)가 걸려 있다.
  - **⚠ 과금 단위는 "문장 수"가 아니라 "행 수"다** — 정확한 규칙은 **`바뀐 행 1 + 갱신된 인덱스 항목 수`**
    이고, 여기서 인덱스에는 **`id TEXT PRIMARY KEY` 같은 암묵 인덱스도 포함**된다(`sqlite_autoindex`).
    실측 대조: `spot_trades` INSERT 3행(= 1 + PK + 명시 인덱스 1), `fee_ledger` INSERT 4행(= 1 + PK +
    명시 2), 비인덱스 컬럼 UPDATE 1행, `spot_candles` upsert 1행(기존 버킷 갱신이라 인덱스 불변).
    DELETE 는 지운 행마다 같은 계산. 그래서 **인덱스를 하나 더 다는 것은 그 테이블의 모든 INSERT 비용을
    올리는 결정**이고, "행 하나 INSERT 하고 나중에 DELETE" 는 왕복 ~4.5행이다.
  - **~~비용의 주인은 봇이다~~ → 이제 아니다(2026-08-14).** 예전엔 분당 24틱 도는 마켓메이커가 쓰기의
    63%를 만들었다(틱당 6행). 지금은 **틱 수와 쓰기가 분리**돼 있다 — 봇은 N틱을 메모리에서 돌리고
    **커밋 1회 = 1행**만 쓴다(상태 UPDATE 하나에 심리+사다리+테이프+진행중 캔들+미정산 누적이 전부
    들어있다). 실측: cron 1회에 **틱 20회 → 쓰기 3행**(전환 전이면 120행). 캔들은 **버킷이 닫힐 때만**
    테이블로 넘어가고(1h·1d — 1분봉은 한 시간치를 한 행으로, 아래 "5차"), 봇 수수료·계량기는 모았다가 한 번에 정산한다.
  - **이제 비용의 주인은 "체결"이다** — 체결 1건이 ~20행이라 하루 3,000건이면 6만 행이다. 그리고 체결
    수를 늘리는 건 사람 손이 아니라 **자동으로 반복되는 경로**다. 그런 경로는 셋뿐이고 전부 계량·차단
    아래에 있다(아래 서킷 브레이커): ①시장 깊이보다 큰 지정가의 **재체결** ②`continuous` 무한 조건부
    ③봇. 특히 ①은 prod 실측으로 **주문 하나가 하루 3,000건**을 체결하고 있었다(§ PARTIAL_FILL_COOLDOWN_MS).
  - **⚠ 봇 경로에서 "행을 남기는" 설계 자체를 피할 것**: 매 틱 통째로 교체되는 스냅샷(호가 사다리,
    체결 테이프)은 **이력이 아니라 링 버퍼**이므로 행으로 쪼개면 안 된다 — 이미 UPDATE 하고 있는 상태
    행의 JSON 칸에 담으면 **쓰기 비용이 0**이다(rows written 은 행 수만 세고 바이트는 세지 않는다).
    이 원칙을 두 번 위반해서 두 번 터졌다: `spot_orders` 사다리 44행/틱(7/31 수정, DB 3.38GB + 쿼리
    한도 950), `spot_trades` 합성 체결 4.5행/틱(8/01 수정, 하루 76만 행 = 전체의 79%).
  - 그래서 **가상 코인을 늘리려면 코인 수만큼 틱을 곱하면 안 된다** — 총 틱 예산(`MM_TICK_BUDGET`)을
    코인들이 나눠 갖고, 유저가 보고 있는 코인은 폴링이 클럭이 되므로 cron 이 물러난다(`POLL_ACTIVE_MS`).
  - **⚠ 남은 유일한 무한 쓰기 경로 = `continuous` 무한 조건부 주문**(§4). 체결 1건이 ~18행(users 1 +
    positions 3 + orders 3 + fee_ledger 4 + conditional 1 + 체결/캔들 등)이라, 1초 간격이던 예전엔
    **하나만 걸어둬도 하루 155만 행 = 월 4,650만 행**이었다 → **재실행 간격 하한 5초**로 월 930만 행까지
    내렸고(§4), 그 위에 아래 서킷 브레이커가 걸려 있다.
  - **⚠⚠ 방어는 2겹이다 — Cloudflare 는 D1 에 지출 상한(hard cap) 기능을 제공하지 않는다.**
    대시보드의 Budget alert 는 **사후 통보**일 뿐이고(그래서 $47 이 다 나간 뒤에 알았다), 지출을 강제로
    끊는 스위치가 없다. 그래서 둘 다 필요하다:
    1. **사람이 먼저 안다 — `npm run d1:budget [일수]`** (`scripts/d1-budget.mjs`, 기본 14일). 날짜별 **D1 쓰기·읽기와
       Workers+Pages 요청 수**를 운영 상한(무료 한도의 95%)과 비교하고, 넘은 날이 있으면 **exit 1** 로 실패한다.
       `npm run d1:budget -- hours 12` 는 **시간별**(쓰기·읽기 행과 문장 수) — 배포 직후 "정말 줄었나"를 다음 날까지 안 기다리고 본다.
       아무도 없는 시간의 쓰기 행이 곧 가상 코인의 유휴 비용이다(2코인 ~130행/시간, 2026-11-20 전엔 정확히 400).
       - GraphQL Analytics 의 **정확한 일별 총계**다. 토큰은 `CLOUDFLARE_API_TOKEN`(Account Analytics·Read) 이 있으면 그것,
         없으면 **wrangler 로그인 토큰**(먼저 `wrangler d1 info` 로 갱신시킨다 — 2026-10-17 확인, 별도 토큰 불필요).
         최근 24시간 합계만 보려면 `npx wrangler d1 info ox64 --json`(rows_read_24h/rows_written_24h).
       - 원인 쿼리는 `wrangler d1 insights` — ⚠ `--count` 를 뭘 주든 **상위 5개 쿼리만** 돌려준다(총계 아님).
       - `npm run d1:check` 는 원시 insights JSON(쿼리별 `totalRowsWritten`/`numberOfTimesRun`).
       - DB 크기는 아무 쿼리의 응답 `meta.size_after` 가 바이트로 알려준다. ⚠ `COUNT(*)`/`GROUP BY` 는
         큰 테이블 풀스캔이라 30초 쿼리 한도에 걸리니 크기 확인엔 쓰지 말 것.
    2. **코드가 스스로 멈춘다 — `functions/_budget.ts` + `usage_meter` 테이블.**
       - **계량 지점은 딱 둘이다**: 봇 틱(`marketMakerTick`, 7행/틱)과 **모든 체결**
         (`_shared.ts feeAccrualStmts`, 20행/체결). 후자에 둔 이유는 그 함수가 **모든 체결 경로가 반드시
         지나는 유일한 병목**이라서다(시장가·지정가·지정가청산·SL/TP·조건부 1회성/반복·강제청산·OX walking
         = 11개 호출 지점 전부). **경로마다 계량을 흩뿌리면 새 체결 경로를 추가할 때 빠뜨리고, 그 누락이
         곧 다음 청구서다.** ⚠ 그래서 조건부 등에 계량을 **따로 넣으면 이중 계산**이 된다(한 번 그랬다가 정리).
       - 체결 단가는 flat **20행**(`ROWS_PER_FILL`, 2027-01-01 에 실측으로 24 → 20). ⚠ **더 내리지 말 것** — 스스로 반복되는 체결(큰 지정가
         재체결·반복 조건부)이 가상 코인에서 실제 19행(새 1분의 첫 체결 +1)이다. 운영 평균 ~17 은 실제 코인(10~14행)이 섞인 값이라 폭주하는
         쪽을 덜 세게 된다. 프린트 줄 수와는 무관하다(테이프 UPDATE 1행, §4).
       - 계량 안 하는 것: 주문 생성/취소/수정, 로그인, 퍼즐, 던전 — 전부 사람 손 속도에 묶이고 1~5행이다.
         즉 이 값은 **총계가 아니라 "폭주 가능한 몫"**(정확한 총계는 위 1번).
       - **⚠⚠ 운영 상한 = 하루 무료 한도의 95%(`DAY_TARGET_ROWS` 95,000, 2026-10-17)** — 방침(유저): "월 허용량 = 무료 사용량의 96%,
         하루 허용량 = 월 허용량의 3.3%" → 30일 기준 하루 한도의 95.04%. 무료 한도는 날마다 리셋되고 넘기면 작업이 실패하므로 남는
         5% 가 마지막 여유다 — **차단선을 이 위로 올리지 말 것**. (같은 날 잠깐 45% 로 잡았다가 이 방침으로 바뀌었다.)
       - **차단은 4단이고, "잃는 게 적은 쪽"부터 끊는다**:
         | 대상 | 일일선(계량값) | 멈추면 잃는 것 |
         | --- | --- | --- |
         | 큰 지정가의 **재**체결 | `NIBBLE_BLOCK_DAY_ROWS` 62,000 | 없음에 가깝다 — 주문은 살아있고 잠시 뒤 이어서 채워진다 |
         | `repeating` 조건부 체결 | `REPEAT_BLOCK_DAY_ROWS` 70,000 | 그 주문 하나가 쉰다(국지적) |
         | **새 진입 주문 접수**(open·limitOpen·conditionalOpen) | `ENTRY_BLOCK_DAY_ROWS` 80,000 | 새 포지션을 못 연다(429 + 이유 문구). 청산·취소·수정·SL/TP 는 되고 시장도 돈다 |
         | 마켓메이커 봇 | `BOT_BLOCK_DAY_ROWS` 87,000 | 가상 코인 시장이 통째로 선다 = **최후 방어선** |
       - 계량 안 되는 몫(주문 생성/취소, 로그인, 게임)으로 8천(`UNMETERED_ALLOWANCE`)을 남긴다 — 10/1 이후 실측 차이(실제 − 계량)는 최대
         9천이었고 그 상당수가 이제 없어진 `spot_trades` 보존기간 DELETE 였다(사용량이 클수록 계량 밖 몫도 커져 넉넉히). 날짜가 바뀌면 자동 해제 — ⚠ 계량기의 날짜는 **UTC**
         (D1 한도가 리셋되는 시각 = 한국 09:00, 2026-10-01 전엔 KST 라 차단선이 최대 1.6배 늦게 걸렸다).
       - **⚠ 거래가 없어도 시청만으로 쓰기가 쌓인다** — 가상 코인 화면 1명 = 봇 커밋 ~3,600행/시간(1초 폴링), cron 이 하루 ~3천(2코인, 2026-11-20 전엔 ~1만).
         그래서 95% 상한이면 가상 코인 시청은 하루 **~23 user-hour** 가 한계다(그 뒤로는 새 진입 → 봇 순으로 멈춘다). 요청 수도
         비슷한 한계를 준다: 95% = 9.5만 요청 ÷ 3,600/시간 = **~26 user-hour**. 늘리려면 폴링 주기(예: 봇 2초·2틱) 같은 구조부터.
       - **월선은 없앴다** — 무료 플랜의 한도는 일 단위라 월 누적은 의미가 없다(`npm run d1:budget` 표시용).
       - **절대 막지 않는 것: 청산·강제청산·이미 걸린 지정가/SL/TP/1회성 조건부의 체결** — 포지션을 줄이는 길을 DB 비용
         때문에 막는 건 더 큰 사고다(그 몫은 걸린 주문 수로 묶여 있다). 봇이 멈춰도 유저는 청산할 수 있어야 한다.
       - **⚠ 계량 문장은 반드시 이미 도는 batch 에 얹을 것**(`meterStmt`) — 단독 실행하면 계량기가 왕복을
         늘려 그 자체로 비용이 된다. 그래서 봇 틱 단가 7 = 실제 ~6행 + 계량기 1행(캔들 새 버킷은 2행이라 실측 6.3 → 7로 올려 잡음)이다.
       - **⚠ 계량 조회가 실패하면 0 을 돌려준다** — 계량기 고장으로 시장이 통째로 멈추는 게 더 큰 사고다
         (그 경우는 위 1번 월 점검이 잡는다). 조회는 isolate 안에서 60초 캐시(차단 중엔 10분)이므로 차단이
         최대 60초 늦게 걸린다(그 사이 수백 행 — 무해). 차단이 걸리면 `console.log('[budget] …')` 를 남긴다
         — 조용한 후퇴라 로그가 없으면 "봇이 왜 멈췄지?"를 알 방법이 없다.
       - 평소(하루 1~1.5만)엔 이 선에 닿지 않는다 — **닿았다면 사용량이 몰렸거나 새 폭주 경로가 생겼다는 신호**이므로,
         임계값을 올리는 게 아니라 `npm run d1:budget` 으로 원인을 찾을 것. ⚠ 운영 DB 에 인덱스 없는 조회를 돌리지 말 것 —
         2026-10-17 에 `spot_candles WHERE buy_volume IS NOT NULL` 확인 조회 몇 번이 하루 읽기의 30% 를 썼다.
  - **원화 마켓(빗썸)의 비용**: 차트·호가·체결·mark·심볼 선택기는 **브라우저 직결이라 Cloudflare 요청·D1 0**. 서버는 원화 심볼이 걸린 요청마다 외부 호출 **평소 +1, 최악 +4**(홍콩 엣지 재시도 — §3, 환율 전용이면 업비트 경주로 최악 +6, 원화 **시장가·SL/TP·조건부 체결**은 호가창(`/v1/orderbook`)까지 평소 +2·최악 +8. 원화 심볼 수와 무관, invocation당 subrequest 50 에 여유). D1 행은 실제 코인 체결과 같다. ⚠ 서버에서 `/public/ticker/ALL_KRW`(171KB) 같은 전종목 조회를 하지 말 것 — CPU 10ms 를 파싱에 태운다.
  - **⚠ 폴링 경로 전수 점검 결과(2026-08-01)** — 클라의 모든 주기 요청 중 **D1 에 쓰기를 만드는 건 둘뿐**이고
    둘 다 위 계량·차단 아래에 있다. 새 폴링을 추가할 땐 이 표에 한 줄을 더할 수 있는지부터 확인할 것.
    | 폴링 | 주기 | D1 쓰기 | 요청 수(§ 10만/일) |
    | --- | --- | --- | --- |
    | `useSpotPoll` → `/api/state?tick=` | 1s (탭 숨기면 정지) | **봇 커밋 1행**(게이트 0.45~0.95s, 2026-08-20 이전엔 선점 UPDATE 1행이 더 있었다) + 체결 시 20행 — 계량·차단 대상 | 3,600/시 |
    | `useTriggerPoll` → `/api/state` | 2.5s (**OX 볼 땐 위가 대신하므로 건너뜀**, 탭 숨기면 정지) | 체결이 성립할 때만 **20행** | 1,440/시 (OX 볼 땐 0) |
    | ~~`Chart` → `/api/spot?candles=1`~~ | — | 위 통합 폴링에 흡수됨(과거봉 로드만 별도, 스크롤 시에만) | — |
    | `SymbolSelect` → `/api/spot?stats=1` ×1(가상 코인 전부) | 5s (드롭다운 열었을 때만) | **0** | 720/시(코인 수와 무관) |
    | `CoinAdmin` → `/api/coins` (운영자만) | 10s (화면을 열었을 때만, 탭 숨기면 정지) | **0** (읽기 전용 — 쓰기는 누를 때만) | 360/시 |
    | `Leaderboard` → `/api/leaderboard` | 5s (모달 열렸을 때만, 탭 숨기면 정지) | **0** (읽기 전용) |
    | `useDungeonStore` → `/api/dungeon` GET | 0.5~4s (탭 숨기면 정지) | **0** (§8 — 계정당 평생 1회 stats INSERT 제외) |
    | `/tf/` 화면 → `/tf/api/*` (§11, 허용 계정만) | 상태 5s · 거래 30s · 자산 60s×2 (탭 숨기면 정지) | **0** (D1 미접촉 — PC 로 프록시) | ~960/시 |
    | XNova 게임(§13) | 하루 한 번 입장표 `/xn/pass` 1건 + 화면을 누를 때마다 Worker `ox64-xn` 1건 | **0** | 사람이 누르는 만큼 |
    | `useMarkPrices` → OKX | 1.2s | **0** (외부 API, D1 미접촉) |
    | 퍼즐 | 폴링 없음 | 클릭당 2~3행 |
    | 상자깡(§10) | 랭킹 모달을 **열었을 때만** 5s (탭 숨기면 정지) | 액션당 **1행**(유저의 모든 상태가 crate_stats 한 행이라 개봉 10연도 1행), 랭킹 폴링은 **쓰기 0** |

  - **⚠⚠ 가상 코인 폴링을 0.2초로 당길 수 없는 이유(2026-08-19 검토)** — "체결·호가가 1초마다 갱신되니
    0.2초로 해달라"는 요청에 대한 결론은 **불가**이고, 막는 건 D1 행 수가 아니라 **요청 수와 쓰기**다.
    ①**요청**: OX 화면 1인이 시간당 3,600 요청(위 표) → 0.2초면 18,000/시간이라 **한 사람이 5.6시간**
    보면 무료 10만/일이 끝나고, 넘긴 순간 Pages Functions 가 실패해 **가상 코인이 아니라 거래 전체가
    멈춘다**. ②**쓰기**: 폴링만 당겨도 봇 재호가 게이트(0.45~0.95초)가 그대로라 **5번 중 1번만 새 데이터**
    → 요청·읽기만 5배 늘고 화면은 거의 그대로다. 진짜 5배 갱신을 위해 게이트까지 0.2초로 내리면 봇 커밋이
    초당 5행(18,000행/시간)이라 cron 몫(3.9만/일)을 빼고 **3.4시간**에 일일 쓰기 한도가 끝난다.
    ③읽기만 여유가 있다(8행 × 18,000 = 14.4만/시간 → 21시간). 그래서 **1초를 유지**하고, 대신 (a)게이트
    상한을 1.1→0.95초로 내려 1초 폴링이 **매번** 새 틱을 받게 했고(1.1초였을 땐 ~15% 의 폴링이 게이트에
    막혀 그 초가 통째로 멈춰 "가끔 2초"로 보였다) (b)**실제 코인 38종은 브라우저↔바이낸스 직결이라 예산과
    무관**하므로 호가 스트림을 `@1000ms`→`@100ms`(표시는 200ms 스로틀)로 당겼다(체결 aggTrade 는 원래 즉시).
  - **⚠ 그래서 "0.5초·0.1초라도" 를 D1 없이 얻는 방법 = 클라 재생(`dripTrades`, 2026-08-19)**: 새 데이터의
    **도착** 주기는 폴링(=요청)에 묶여 있어 못 줄이지만, 한 폴링에 오는 건 봇 틱 하나가 찍은 체결
    **2~40건(평균 ~12 — 낮은 확률로 몰리는 "flurry" 틱이 있다)** 이다. 그걸 통째로 top 에 꽂으면 "1초에 한 번 덜컥"으로 보이므로, 시간순으로 조금씩
    (`REVEAL_MIN_GAP_MS`=100ms ~ `REVEAL_MAX_GAP_MS`=250ms 간격, `REVEAL_WINDOW_MS`=700ms 안에 완료)
    내보낸다 → 목록이 실제 테이프처럼 흐른다. **이미 받은 데이터를 순서대로 꺼내는 것이라 요청·읽기·쓰기가
    하나도 안 늘고**, 대가는 그 묶음의 가장 새 체결이 최대 0.7초 늦게 보이는 것뿐이다(헤더 현재가·차트는
    그대로 즉시 갱신 → 목록 맨 위가 현재가를 반 박자 뒤따라간다 = 실제 거래소 테이프와 같은 모양).
    - **⚠⚠ 해상도의 상한은 타이머가 아니라 "그 초에 존재하는 체결 건수"다.** 0.1초 간격이면 스텝당
      1~2건 = 사실상 한 건씩 내보내는 것이고, 공개 횟수는 곧 초당 체결 건수다. 여기서 더 잘게 쪼개도
      보여줄 게 없어 빈 스텝만 늘어난다 — 더 촘촘히 흐르게 하려면 `BOT_TRADES_PER_TICK_MIN/MAX` 를 올려
      **체결 자체를 더 많이 찍어야** 한다(테이프는 링 버퍼 JSON 이라 D1 비용은 0). 2026-08-31 에 계층
      분포를 넣으면서 실제로 그렇게 했다 — 건수를 2배로 늘리고 **평균 크기를 절반으로 낮춰** 캔들 거래량은
      그대로 두었다(§ 수량의 계층 분포). 건수만 올리면 그건 시장 데이터(거래량) 변경이 된다.
    - **호가 사다리는 이 방법이 안 통한다** — 봇 틱당 스냅샷이 하나뿐이라 쪼갤 중간 상태가 없다(그대로 1초).
  - **호가까지 0.5초로 보이게 하려면 `runBotTicks(…, 2)`(폴링당 2틱)** 로 가야 하는데, 이것도 **D1 은 공짜**다
    (N틱 메모리 → 커밋 1회 구조라 틱을 늘려도 쓰기 1행). 공짜가 아닌 건 **시장 동역학**이다: 봇 틱 레이트가
    지금도 "보고 있으면 60/분 vs 안 보면 12/분(cron)" 으로 5배 벌어져 있는데, 2틱이면 10배가 되고 1분봉 폭이
    √2배(2.2%→3%)로 벌어진다 — 중간 사다리를 응답에 실어 클라가 0.5초 뒤 두 번째 상태를 그리는 작업 + **`npm
    run sim:bot` 재보정**이 선행돼야 한다. 지금은 안 했다.
  - **정말 0.2초가 필요하면 폴링이 아니라 스트리밍(SSE)이다** — 한 요청으로 연결을 유지하며 서버가
    메모리에서 틱을 굴려 push 하면 요청·읽기·쓰기가 **오히려 줄어든다**(연결 1개가 수십 틱을 커버하고
    커밋은 마지막에 1회 = 지금의 "N틱 메모리 → 커밋 1회" 구조를 그대로 늘린 것). 걸리는 건 D1 이 아니라
    다른 두 한도다: **invocation당 D1 쿼리 50** 과 **CPU 10ms**(prod 콜드 isolate 에선 24틱 버스트만으로 ~6ms — 한 연결에 넣을 수 있는 틱이 생각보다 훨씬 적다)
    → 연결을 5~10초로 끊어 재연결하는 설계가 필요하고, 봇 틱 레이트가 5배가 되므로 **`npm run sim:bot`
    재보정이 선행**돼야 한다(1분봉 폭·국면 점유율이 틱 수에 직접 걸려 있다).


## 7. 퍼즐게임 (ox64.app/b, `functions/api/puzzle.ts` + `src/puzzle/`)

> "헬로타운 스핑크스 보석찾기"를 확장한 미니게임. **트레이딩과 완전히 무관** — 같은 계정(세션 쿠키 공유)을
> 쓰지만 재화·기록은 별도 테이블(`puzzle_stats`/`puzzle_games`). `src/main.tsx` 가 `location.pathname` 으로
> 진입점을 동적 import 해 트레이딩 번들이 딸려오지 않는다(라우터 없음).

- **규칙**: NxN 격자에 1~6칸짜리 보석이 숨어 있고, 칸을 열면(코스트 1) 빈 땅/조각 + 조각이면 **색(종류)과
  상하좌우 어느 방향으로 이어지는지("부위")** 를 보여준다 — 지뢰찾기식 숫자 힌트 아님. 보석 구성(색·모양·개수)은
  시작 전부터 범례(`Legend.tsx`)로 보이고 다 연 종류는 취소선. 전부 획득=클리어(보상), **재화 0=게임오버**, 판은 무한 재시작.
- **⚠ 서버 권위 = 보드 정답은 서버만 안다**: `puzzle_games.board` 와 `gems[gemId].cells` 는 응답에 절대 안 싣는다.
  `publicGame()` 이 `revealed` 칸만 `{x,y,gemId,label,color,connects}` 로 내려주고, `connects`(`connectsFor()`)는
  이어지는 방향만 알려준다 — 어디서 끝나는지는 열어봐야 안다.
- **범례(`legendOf()`)**: 종류별 `{색,모양,개수,찾은 수}` 만(위치 없음). 레벨 선택 화면도 `levels[].types` 로 같은 정보.
  ⚠ 오픈 직후 판이 끝나 서버 `activeGame` 이 `null` 이 되면 클라(`usePuzzleStore.open`)가 로컬 `legend` 의 `found` 를 +1 한다.
- **재화(`puzzle_stats.currency`)**: 시작 60, 영구 누적. 오픈마다 `OPEN_COST`(레벨 무관 1)를 조건부 UPDATE(`currency >= cost`)로
  원자 차감 — 실패면 오픈 자체 거부(상태 불변). 클리어 `reward` 는 레벨1=12 ~ 레벨10=105. 운 나쁘면 적자는 의도된 리스크.
  **재화 0 일 때만** `refill`(+40, 1일 5회, KST — `refill.ts` 패턴).
- **레벨 1~10**: 보드 6×6~12×12·구성(`LEVELS[].plan`)·보상이 완만히 커진다. **서버가 `GET /api/puzzle` 의 `levels` 로
  기준표를 내려주고 클라는 그대로 렌더**(중복 정의 없음). ⚠ 밸런스는 초기 추정값 — 체감 난이도는 `LEVELS` 한곳만 조정.
- **보석 모양(`SHAPES`)**: single/domino/tromino/square/cross/big(1~6칸). `generateBoard` 가 무작위 회전+반전으로 최대 300회
  시도해 놓고 실패한 인스턴스는 조용히 스킵. `Board.tsx` 는 열린 칸을 색 배경 + `connects` 방향 돌기로 그린다.
- **한 계정당 활성 1판**: `start` 가 기존 `active` 판을 전부 `abandoned` 로 접는다(코스트 환불 없음 — 그게 페널티).
  `abandon` 은 명시적 포기(같은 처리).
- **⚠ 클라는 서버 `activeGame` 스냅샷에 의존하지 않는다**: 그건 `status='active'` 만 찾아 승/패 직후 `null` 이 된다.
  `open` 응답의 `gameStatus`/`cell`/`justCompleted`/`reward` 를 로컬 보드에 이어붙여야 마지막 보드가 배너와 함께 남는다.
- **라우팅**: `main.tsx` 가 `/b` 면 `PuzzleApp.tsx` 를 동적 `import()`(별개 청크). 새로고침 404 는 `public/_redirects`
  (`/* /index.html 200`)로 폴백 — Functions·정적파일이 먼저 매칭되므로 `/api/*` 무영향.

## 8. 5분 던전 (ox64.app/5m, `functions/api/dungeon.ts` + `src/dungeon/`)

> 원작 "5-Minute Dungeon"(손패를 실시간 동시에 내어 요구 아이콘 조합을 맞추고 5분 안에 클리어하는 협동 카드게임)의
> 온라인 재현. **트레이딩·퍼즐과 무관** — 같은 계정, 재화 없이 승패 통계만 `dungeon_stats`. 카드 텍스트는 베끼지 않고
> **메커니즘**만 재현, 영웅·카드·몬스터는 오리지널. 규모: 아이콘 5 · 영웅 6 · 몬스터 24 · 함정 6 · 포션 4 · 보스 4 · 던전 4.

- **⚠ 동기화 = Durable Objects/WebSocket 아니라 D1 + 짧은 폴링**: DO 는 별도 Worker 배포가 필요한데 무료 플랜 목표(§6)라
  새 인프라를 안 늘리고 OX 마켓메이커(`useSpotPoll`)와 같은 패턴을 재사용했다(불가능해서가 아니라 잘 돌고 배포가 안 늘어서).
  액션(POST)은 자기 응답으로 즉시 갱신하므로 폴링 지연은 "남이 한 일이 보이기까지"에만 영향. ⚠ 간격을 줄이려면 §6 먼저.
- **⚠ 폴링은 적응형(`useDungeonStore.delayFor`)이고 전제는 "GET 이 싸다"**: 진행 중 0.5s / 로비 1s / 종료 2s / 방 없음 4s,
  자기 자신을 재예약하는 `setTimeout` 루프. **GET 은 D1 왕복 2회·쓰기 0회를 유지할 것** — (stats+내 방코드)/(방+파티원)을
  각각 `batch`, stats 행은 없을 때만(계정당 평생 1회) INSERT. 예전엔 왕복 6·쓰기 2(`ensureStats` 의 `INSERT OR IGNORE` 를
  폴링마다)라 4인 한 시간에 무료 쓰기 한도(10만/일)를 태웠다. 클라는 직전 응답과 JSON 이 같으면 `setState` 스킵
  (`lastSnapshot`); 타이머는 `GameBoard` 자체 250ms 틱.
- **파티**: 방 코드 6자(O/0/I/1 제외), 1~4명, 영웅 중복 불가. 유저는 최대 1개 방 — `dungeon_players.user_id` 로 서버가
  "내 방"을 역참조하므로 코드 위조로 남의 방을 못 만진다.
- **영웅 6종**(`_dungeonData.ts HEROES`), 각 16장(주 9 + 보조 4 + 와일드 2 + 특수 1): 바바리안(힘, 요구치 한 항목 즉시 3) ·
  위저드(마법, 체력 +2) · 닌자(민첩, 내 손패 보충) · 팔라딘(신성, 다음 함정 무효) · 드루이드(자연, 전원 손패 보충) ·
  음유시인(덱 절반 와일드, 남은 요구치에 2 자동 분배). 특수는 판당 1회, `useSpecial` 전용(일반 카드처럼 내면 서버가 거부).
- **⚠ 난이도는 인원수 스케일**(`partyScale`, 요구치는 3인 기준): 1인 0.55 · 2인 0.8 · 3인 1 · 4인 1.2배.
- **⚠ 파티가 못 내는 아이콘은 'any' 로 완화**(`adaptReq`): 안 그러면 커버 못 하는 몬스터에서 타이머 끝까지 교착. 덱 생성 시
  커버 아이콘 몬스터 우선 + 남는 미커버 아이콘은 «아무거나» → 어떤 조합이든 클리어 가능.
- **손패는 전원 공개**(`PlayerOut.hand`), 단 **개인 덱·몬스터 덱의 남은 순서는 서버만**(`deck_json`, 응답엔 개수만) — 서버 권위.
- **몬스터/함정/포션/보스**: 몬스터·포션은 `{아이콘:수량}` 요구치, 누구나 기여 → 충족 시 즉시 격파(포션은 체력 회복, `MAX_HP`=10).
  **함정은 공개 즉시 자동 발동**(체력 차감 + 전원 손패 일부 버림·리드로우) 후 다음 카드로(연쇄 처리, `revealNext`); 팔라딘 방벽
  (`dungeon_rooms.ward`)이 하나를 무효화. **보스는 항상 마지막 카드**, 2페이즈 — ⚠ `req2` 는 **현재 카드가 들고 다닌다**
  (큐에서 빠진 뒤라 덱엔 없다), 클라에 "다음 페이즈 예고"로 내려간다.
- **이벤트 로그**(`dungeon_rooms.log_json`, 최근 20): 함정·격파·페이즈·특수·승패를 `EventLog.tsx` 가 보여준다 — 폴링이라
  놓친 사건을 따라잡는 용도.
- **⚠ 동시성 = `version` 컬럼 낙관적 동시성**: `UPDATE dungeon_rooms … WHERE code=? AND version=?`, 0행이면 재조회 후 재시도
  (`applyContribution`, 최대 5회). **⚠ D1 batch 는 0행 UPDATE 도 성공으로 본다**(§4) — 격파→다음 카드·승패 확정은 **버전 가드
  UPDATE 를 단독으로 먼저 실행해 `meta.changes>0` 을 확인한 뒤에만** 후속 쓰기(남의 손패·통계)를 한다. 성공 전엔 아무것도
  안 쓰므로 재시도가 항상 안전.
- **⚠⚠ 남의 손패는 "바뀐 사람만, 버전 가드로"(카드 복사 버그)**: 전원 손패를 스냅샷으로 덮어쓰면 그 사이 카드를 낸 사람의
  손패가 옛 상태로 되돌아가 **기여는 집계되고 카드는 손에 돌아오는 복사**가 난다. 함정이 실제로 바꾼 사람만, 그 사람의
  `version` 이 그대로일 때만 쓰고 가드에 걸리면 그 버림 효과만 건너뛴다. 닌자/드루이드 보충도 동일. **`dungeon_players` 의
  hand/deck/discard 를 쓰는 코드는 반드시 이 규칙.** 회귀 검증: 4인 동시 연타 스트레스에서 (손패+덱+버림)=16장 유지.
- **⚠ 동시 입력은 에러가 아니라 재시도 대상**: 남의 격파 처리로 내 `version` 이 올라 `playCards`/`rest` 가 0행이면 서버가
  최신 상태로 몇 번 재시도해 조용히 성공시키고, 정말 카드가 넘어갔을 때만 이유("그 사이 다음 카드로 넘어갔습니다")를 돌려준다.
- **5분 타이머 = 폴링 시점 평가**(`expireIfNeeded`): `ends_at` 을 클라에 실어 카운트다운만 로컬, 서버는 다음 요청 때
  `Date.now() > ends_at` 이면 `lost`. 돈이 안 걸려 cron 불필요.
- **승패**: 보스 2페이즈 클리어=`won`(`best_clear_ms` 갱신). 타이머 만료 / 체력 0 / 전원 지침(`allExhausted`)=`lost`.
  확정 시 전원 `games_played`(+wins)를 한 batch.
- **방 나가기**(`leave`): 로비/종료에서만(진행 중 불가). 방장 승계, 마지막 인원 나가면 방 삭제.
- **UI 원칙**: `Rules.tsx`(로비 기본 펼침)·`IconLegend`·카드 타입 힌트(`EVENT_TYPE_META.hint`)·버튼 `title`. 카드엔 이모지 +
  **속성 이름**. "전부 내기"(`planAutoPlay`)는 전용 아이콘을 와일드보다 먼저, 남은 필요량을 넘지 않게 큰 값부터 배치.

## 9. 미니 RTS (ox64.app/s1, `src/sc/`)

> 스타크래프트1 스타일 RTS(테란 1종족, AI 1:1). 채집→인구→테크→교전 루프 재현. **블리자드 리소스 전혀 안 씀** — 그래픽은
> 전부 도형, 수치도 오리지널.

- **⚠ 이 게임만 서버가 없다(전부 클라)**: 초당 수십 회 시뮬은 Functions+D1 폴링으로 불가(던전 0.5s 의 40배). 온라인 대전을
  포기하고 AI 단일 플레이, 로그인도 `/api/*` 호출도 없다(`functions/` 에 대응 파일 없음).
- **⚠ 전적은 localStorage**(`ox64_s1_record`): 시뮬이 클라에 있어 서버에 기록해도 위조 가능 — 서버 권위 기록 옆에 가짜 권위를
  두지 않는다.
- **고정 틱 30Hz**(`TICK_S`): 렌더는 rAF, 시뮬은 누적 시간을 고정 간격으로만 전진(프레임레이트 무관 속도). 큰 dt 는 한 번에
  250ms 까지만 소화.
- **맵**: 64×64 타일(24px), **180° 회전 대칭** + 두 본진 연결성을 플러드 필로 확인(안 되면 재생성).
- **길찾기**: 그리드 A*(최소 힙, 대각 모서리 관통 금지, 평활화). ⚠ **유닛은 장애물로 넣지 않는다**(부대가 서로 막는다) —
  겹침은 분리력(`separate`), 막히면(`stuck`) 재탐색.
- **전장의 안개**: `explored` + `visible`. 적 유닛은 시야 안만, 적 건물은 한 번 본 자리면 계속. ⚠ **플레이어 쪽만 계산**
  — AI 는 전지형(의도적 생략).
- **⚠ 키보드로 화면 이동은 방향키**: 알파벳은 명령에 쓴다. `controls.ts`의 명령과 단축키를 HUD와 공유하고 `input.ts`에서
  포인터·터치를 월드 좌표로 변환한다. 줌을 바꾸면 전장, 미리보기, 선택, 미니맵 모두 같은 `Viewport` 기준으로 계산한다.
- **건설**: 배치 중 취소는 무료, 일꾼의 중단은 공사장 유지, 공사장 취소는 75% 환불이다. 착공 뒤에는 대상 ID를 따라간다.
  취소 시 통행 격자와 간헐천 점유를 즉시 해제하며, 재개는 기존 공사장에 비용을 다시 청구하지 않는다.
- **⚠ 게임 상태는 React state 아니라 ref**: 루프가 state 를 읽으면 클로저가 낡고 쓰면 60fps 리렌더. React 는 HUD(8Hz 스냅샷)만,
  미니맵은 10Hz.
- **⚠⚠ 모바일 흰 화면 = 캔버스 백버퍼 재할당 루프**: `canvas.width=` 대입은 백버퍼 통째 재할당인데 모바일 주소창 때문에
  `clientHeight` 가 프레임마다 바뀌어 초당 60번 수 MB 재할당 → 탭 사망. 방어 3겹: (1) `100dvh`(폴백 `h-screen`) (2) 캔버스
  `touch-action: none` + `overscroll-behavior: none` (3) **8px 임계값** 아래 흔들림 무시. **캔버스 크기 코드를 건드릴 때 이
  임계값을 없애지 말 것.**
- **⚠ 터치엔 우클릭이 없다 — 탭이 선택과 명령을 겸한다**: 내 유닛/건물 탭=선택, 그 외(빈 땅·적·자원) 탭=선택된 것들에 명령,
  드래그=범위 선택, 두 손가락=이동·확대. 마우스는 좌=선택/우=명령/휠 드래그=화면 이동. 가장자리 스크롤은 마우스 전용.
- **⚠ 게임 루프 예외는 에러 바운더리가 못 잡는다**: rAF 콜백은 React 밖 — 루프 본문을 `try/catch` 로 감싸 화면에 띄우고,
  렌더 쪽은 `ErrorBoundary`.
- **AI**: 0.5s 마다 판단, 일꾼 14 → 인구 → 배럭 → 리파이너리 → 팩토리 → 병력 → 공격/후퇴. ⚠ **미네랄이 남으면 생산 시설
  부족** — 배럭 최대 6·대기열 3칸까지 채운다(예전 상한 3·1칸엔 1,000 넘게 쌓였다).
- **연습 모드**: AI는 2초 단위로 판단하며 첫 170초 동안 공세를 보류한다. 연습 경기는 전적에 넣지 않는다.
- **검증**: `npm run check:rts`로 건설·명령·카메라·장거리 길찾기와 AI 대 AI 종료를 확인한다. 실제 캔버스와 터치는 브라우저에서 검증한다.

## 10. 상자깡 (ox64.app/c, `functions/api/crate.ts` + `functions/_crateData.ts` + `src/crate/`)

> 상자를 까서 재료·골드를 얻고 **같은 재료 2개를 합쳐(merge) 레벨을 올려 값을 불리는** 미니게임. 트레이딩·퍼즐·던전과 무관,
> 같은 계정. 재화(`crate_stats.coins`, 골드)는 USDT 와 별도 컬럼. 싱글플레이라 폴링 없음(랭킹 모달만 예외).

- **⚠⚠ 한 유저의 모든 상태가 `crate_stats` 한 행이다** — 인벤토리(`inv_json`)·보유 상자(`crates_json`)·도감(`seen_json`)이
  JSON 칸이라 개봉 10연도 **쓰기 1행**(§6, `book_json` 과 같은 사상). **아이템을 행으로 쪼개는 설계로 되돌리지 말 것** —
  개봉 한 번이 수십 행이 된다. 한 요청 = 읽기 1행 + 쓰기 1행(신규만 INSERT 1) → 쿼리 한도(50)와 무관.
- **⚠ 밸런스 진실원본은 `functions/_crateData.ts` 하나. 확률·가격·가치를 건드렸으면 반드시 `npm run sim:crate`**
  (`scripts/sim-crate.ts`, 상자당 20만 회). 회수율은 **나온 상자를 재귀적으로 끝까지 깐 값**으로 잰다. 합격선:
  naive(머지 없이 다 팔기) 78~92% · optimal(끝까지 머지) 125~320% · 두 정책 비 1.3 이상 · **요일 이벤트 7일 평균 naive
  100% 미만** · 잭팟의 optimal 몫 5% 미만. (2026-09-10 실측: naive 83~86% / optimal 132~203% / 이벤트 평균 90.4%.)
  **⚠⚠ 핵심 불변식: 상자만 까서 다 팔면 반드시 적자(naive < 100%)** — 넘으면 상자만으로 골드가 불어나는 무한 인플레.
  돈을 버는 건 머지다. 보상 장치는 하나하나 몇 %p 씩 얹히므로(처음 넣었을 때 naive 106%) 합계를 시뮬로 다시 잴 것.
- **보상 장치** — 숫자를 올리는 대신 **눈에 보이는 사건**으로(같은 +15% 라도 "✨ 보너스! 2개 더"는 매번 보인다):
  | 장치 | 내용 | 기여 |
  | --- | --- | --- |
  | ① 개봉 보너스(`BONUS_TIERS`) | 개봉마다 **하나만** — ✨보너스 14%(+2개) · 🔥더블 5% · ⚡트리플 1.2% · 💥메가 0.25%(×5+2개) | +14%p |
  | ② 마일스톤(`MILESTONES`) | 누적 40/200/1000회마다 상자, **`opened` 컬럼이 게이지**(저장 상태 0) | +8%p |
  | ③ 대량 개봉(`rollBulkBonus`) | 10개 이상이면 35% 확률로 공짜 1개 | +3.5%p |
  | ④ 업적(`ACHIEVEMENTS`) | 21개, 누적 통계 기준선 넘으면 자동 지급 | 일회성 |
  | ⑤ 요일 이벤트(`DAILY_EVENTS`) | 🎁선물·⛏️광부·💰황금·🧩조각·📦할인·🍀행운·🎉축제 | +9%p(7일 평균) |
  - **⚠⚠ ⑤는 KST 날짜에서 파생**(`eventOfDay(todayKst())`) — 저장 상태·스케줄러·cron 없음. 할인은 `priceOf(level, ev)` 가
    상점 응답과 구매 검증 **양쪽**에 적용. **7일 평균이 100% 를 넘으면 안 된다** — `sim:crate` 가 요일별·평균을 찍고 평균
    100% 이상이면 실패. 이벤트를 세게 하려면 평상시 드롭을 같이 낮출 것.
  - ⚠ 이벤트 잭팟 배수는 잭팟 슬롯에만(`slot.jackpot && ev`). ⚠ ③은 확정 지급 금지("10개마다 1개"면 +10%p 로 밸런스의 주인).
    ⚠ ①의 추가 항목은 잭팟 슬롯 제외(`rollExtraRewards`).
  - **⚠⚠ 업적 수령 기록은 `seen_json` 에 `a:<key>` 로** — prod 에 ALTER 를 못 돌려 컬럼을 못 늘렸다. `parseInvKey` 가 `null`,
    도감은 `CATS` 기준이라 재료에 안 섞인다. **재료 카테고리에 `a` 금지.** 지급은 `grantAchievements(w)` 한 곳(모든 액션 끝)
    에서만. 응답 `achieved`(방금 받은 것)와 `achievements[].done`(이미 받았나)은 다른 필드.
- **⚠ 이모지는 Unicode 11.0 이하만** — 12.0+(🪵 등)는 구형 폰트에서 두부(□)로 뜬다(목재는 🌳 로 교체).
- **머지 규칙** — 같은 카테고리·같은 레벨 2개 → 다음 레벨 1개, 가치 `MERGE_MULT`(2.25)배(개당 1.125배 = 유일한 성장 동력).
  **카테고리는 절대 안 바뀌고 레벨만 오른다.** 상자는 머지 대상 아님. 카테고리 8종 — 약초/목재/광석/섬유/보석/정수 **Lv1~12**
  (`MAX_MAT_LEVEL`), 상자조각 Lv1~4, 골드복권 Lv1 고정. 상자 Lv1~5(100 / 450 / 2,000 / 9,000 / 40,000골드).
  - **⚠⚠ 레벨 상한을 바꾸면 `MERGE_MULT` 도 재조정** — Lv1→최고 가치 배율은 `(MERGE_MULT/2)^(상한-1)` 로 상한에 지수 반응
    (6→12 로 올리며 2.35 를 두면 2.24→6.28배로 폭발, 2.25 로 3.65배).
  - ⚠ 상위 상자는 이미 합쳐진 고레벨 재료를 주므로 optimal 이 상위일수록 낮다(Lv1 203% → Lv5 132%) — 정상.
- **⚠⚠ 골드복권(`lotto`)** — 레벨 없음, **팔 수도 합칠 수도 없고 긁기만**(`noSell`, `maxLevel: 1`). `base` 는 **상금 기준액**
  (`LOTTO_BASE` 300)이고 상금은 0.1~800배, 기대 배수 2.57.
  - ⚠ 총자산·파산 판정은 판매가가 아니라 **기대 상금**(`inventoryValue`) — 안 그러면 복권 부자가 빈털터리로 판정된다.
  - ⚠ `noSell` 은 `loadState` 응답에 반드시 실을 것(판매 버튼 숨김 근거). ⚠ 꼬리를 키우면 기대 배수 재계산(`p×mult` 큰 항이 평균을 끈다).
- **⚠ 상자조각 일괄 개봉은 인벤토리 헤더 전용 버튼** — `mergeAll` 에선 일부러 뺐다(도박은 직접 눌러야). 한 요청 처리량
  `MAX_MERGE_TIMES`(200)를 클라에 내려주고(넘겨 보내면 조용히 잘린다), 결과는 **레벨별 집계**로 돌려준다.
- **⚠ 상자조각은 유일한 예외** — 최고 레벨(Lv4) 2개 → **랜덤 상자**(`SHARD_CRATE_ODDS`). 기댓값(444)이 Lv4 2개 판매가(260)보다
  확실히 높아야(×1.71) "조각은 합쳐라"가 성립 → `sellAll`·`mergeAll` 은 조각 최고 레벨을 건드리지 않는다.
- **⚠ 잭팟(`JACKPOTS`)** — 모든 상자 공통 1/2,000 · 1/25,000 · 1/250,000 슬롯, 보상은 상자 가격 ×25 · ×150 · ×1,500.
  **`Σ(p × mult) ≤ 0.05`(가격의 5%)** — 넘으면 밸런스의 주인이 잭팟이 되어 "많이 까면 확률적으로 이기는" 인플레.
- **⚠ 서버 권위** — 추첨(`rollCrate`)·머지·판매·잔고 전부 서버. 확률표·가격·가치는 `GET /api/crate`(`cats`/`shop`/`shardOdds`)로
  내려주고 클라는 그대로 렌더 — **클라에 표를 또 적지 말 것**(VIP 표와 같은 이유).
- **⚠ 모든 액션은 read-modify-write 라 `version` 가드 필수** — `commit()` 이 `WHERE user_id=? AND version=?` 로 막고 0행이면
  재시도(더블클릭이면 재현). **새 액션은 `commit()` 을 우회해 UPDATE 하지 말 것.**
- **애니메이션은 "아주 살짝만"**(`crate.css`, 0.2~0.7초). 여러 개 개봉은 같은 보상끼리 합산(`aggregate`)해 한 번에; 흔들림은
  `Promise.all` 로 최소 시간 보장.
- **⚠ 인벤토리는 6×8 고정 격자 + 페이징**(`Inventory.tsx`) — 빈 칸도 그려 항상 48칸(높이 고정), 조작은 격자 아래 **액션 바
  한 곳**(`min-h` 로 고정).
  - **한 칸 = 재료 1개(스택 아님)** — 머지가 "둘 겹치기"라 스택이면 상대가 사라진다. DB 는 개수만 저장 → D1 비용 동일.
    정렬 카테고리 → 레벨 오름차순.
  - ⚠ 포인터 좌표를 리렌더에 안 태운다 — 고스트는 `ref` 로 DOM 직접 이동, 리렌더는 드롭 대상이 바뀔 때만. 고스트는 항상 마운트
    + `pointer-events: none`.
  - ⚠ 선택 칸은 같은 그룹의 아무 칸으로 폴백(개수가 줄어 인덱스가 사라져도 액션 바 유지).
  - **⚠⚠ "끌 수 없다"≠"누를 수 없다"** — `onDown` 이 `count < 2` 에서 return 하면 그 칸은 선택 자체가 안 된다. `down` 은 항상
    기록하고 `draggable` 로 드래그만 막으며 `onUp` 은 `d` 없어도 탭 처리.
  - ⚠ 개수 배지는 "이 페이지에서 처음 나오는 칸"(`badgeAt`), 자릿수 늘면 `countClass`/`fmtCount`(만/억). 크기 클래스는 **완성된
    문자열로**(Tailwind 정적 스캔).
  - 끌어 놓기 · 탭(선택, 같은 종류 재탭=머지) · 호버 툴팁(PC 전용)을 같은 포인터 이벤트로 처리.
- **랭킹**(`GET /api/crate?board=1` + `Leaderboard.tsx`) — 골드 순위. 모달 열린 동안 5s, 탭 숨기면 정지.
  - **⚠ 읽기 전용 유지** — 폴링에 쓰기가 붙으면 "스스로 반복하는 쓰기 경로"(§6). 서버도 SELECT 하나.
  - 정렬은 `coins` 로 SQL `LIMIT 100`, 총자산(JSON 파생) 정렬은 그 100명 안에서 **클라가**. 두 기준을 함께 보여주는 이유:
    재료를 쌓으면 골드 순위는 내려가도 총자산은 그대로다.
- **⚠⚠ 회생 — 지원은 돈이 아니라 상자로**: 가난할수록 회복이 어렵다(머지엔 같은 재료 2개가 필요한데 골드 몇 푼으론 상자 한두
  개라 재료가 흩어져 적자만 반복). 상자를 여러 개 줘야 머지가 성립한다.
  - 두 단계, **컬럼 추가 없이** `refill_date`+`refill_count` 로: 그날 첫 수령(`refill_count === 0`)은 조건 없는 일일 지원(Lv1 상자
    4 + 200골드), 그 뒤는 **총자산 < 상자 3개 값**일 때만 파산 구제(상자 3 + 400골드, 하루 4회). 일일 지원에 조건이 없는 건
    부자에겐 푼돈·빈털터리엔 생명줄이라 그 자체가 따라잡기 장치.
  - **⚠ 파산선은 "상자 3개" 값**(`BROKE_CRATES`) — 1개론 머지가 안 성립해 "구제받았는데 회생 불가".
  - **⚠ 회생 검증은 `sim:crate`**(골드 0·재료 0 에서 14일): 합격선 **파산 탈출 60/60**(지원을 끄면 0/60). KST 날짜 바뀌면 자동 초기화.

## 11. TradFi 봇 현황 (ox64.app/tf, `tf/` + `functions/tf/` + `functions/_tf.ts` + `public/tf/`, 2026-12-06)

> 운영자 PC 에서 도는 **바이낸스 TradFi 실거래 봇**의 읽기 전용 화면을 ox64 주소로 보는 것. 트레이딩·게임과 무관하고 ox64 는 **통로**일 뿐 —
> 화면도 데이터도 원본은 PC 에 있다(봇 프로젝트 `D:/Project/harness/invest/1201`, 화면 서버 `tweb/server.py` = 127.0.0.1:8734, 그 문서 `docs/TWEB.md`).

```
브라우저 → /tf/ (Pages 함수: ox64 세션 + 허용 계정 → 정적 public/tf/index.html)
        → /tf/api/{state,trades,equity,events} (함수: 같은 확인) → 서비스 바인딩 TF → Worker ox64-tf
        → Workers VPC 서비스 ox64-tweb → 터널 ox64-tf(PC 의 cloudflared, QUIC) → 127.0.0.1:8734 tweb(GET 넷만 엔진 8732 로)
```

- **⚠ 허용한 ox64 계정만** — 실계정 자본·포지션이 보인다. Pages 비밀값 `TF_VIEWERS` = 사용자 **id** 쉼표 구분(지금 q·q1, 사용자 지정). 비면 아무도
  못 본다. 바꾸기: `npx wrangler pages secret put TF_VIEWERS --project-name ox64`(새 배포부터 적용 — 빈 커밋이라도 푸시). 판정은 HMAC 세션뿐(D1 0).
  거절이면 화면 껍데기도 안 준다(`tfDeniedPage` — 401 로그인 안내 / 403 이 계정은 안 됨). 정적 JS·CSS 는 누구나 받을 수 있다(데이터 없음).
- **⚠ 공개 주소가 하나도 없다** — 터널에 public hostname·ingress 없음, Worker 는 workers.dev·프리뷰 꺼짐. PC 로 들어오는 길은 VPC 서비스(127.0.0.1:**8734**
  만 — 엔진 8732 는 못 간다) 하나이고 그 바인딩은 `ox64-tf` 만 가진다. tweb 도 GET 넷만 넘기고 Host 허용 목록(127.0.0.1)으로 걸러 이중이다.
- **화면 = 자동 복사본**: `npm run sync:tf` 가 tweb/static 을 public/tf 로 복사하며 절대 경로(`/app.js`, `/api/state`)를 상대 경로로 바꾸고(ox64 의 `/api/*` 는
  트레이딩 API 다), 401·403 을 "로그인 필요"로 읽게 한다. 바꿀 자리를 못 찾으면 멈춘다(원본 모양이 바뀐 것 — 규칙을 같이 고칠 것). 상대 경로라
  **`/tf/` 끝의 / 가 필수**(`/tf` 는 함수가 308). 글꼴 `fonts/*.woff` 도 복사하므로 CSP 두 곳(`_tf.ts TF_PAGE_HEADERS`·`_headers`)에 `font-src 'self'` 가 있어야 한다.
  **주소는 넷뿐**(Worker 화이트리스트 — 늘리면 `ox64-tf` 수동 재배포): 새 자료는 tweb 이 기존 응답에 덧붙인다(state 의 `tw`·trades 의 `eb`·`equity?tf=` 봉).
- **앱 두 개**(2026-12-21 — 사용자 "ox64 앱을 누르면 tf 가 열림"): /tf/ 는 자기 manifest(`public/tf/manifest.webmanifest` — id `/tf/`, start_url·scope `./` = /tf/, 청록 아이콘)로
  ox64 앱(id `/`, 범위 `/`)과 **다른 앱**이다. ⚠ 범위가 겹쳐(/ ⊃ /tf/) 안드로이드 크롬은 ox64 앱이 먼저 깔려 있으면 /tf/ 에서 '앱 설치' 대신 'ox64 앱에서 열기'를
  보일 수 있다 → **TradFi 를 먼저, ox64 를 나중에** 설치. CSP 두 곳에 `manifest-src 'self'`. sync 가 manifest 의 상대 경로·id 를 확인하고 아이콘까지 복사한다.
- **응답 코드**(화면 탭 밑 알림 줄 문구가 갈린다): 401·403 로그인 · **502 = PC·터널 끊김**(VPC fetch 예외, 8초 타임아웃) · **503 = 엔진 꺼짐**(tweb 이 준 것 그대로).
- **PC 쪽**: cloudflared = `%LOCALAPPDATA%/cloudflared/cloudflared.exe`(2026.12.0, VPC 는 2025.7.0 이상·QUIC 필수 — UDP 7844 가 막히면 /tf 만 502),
  토큰 = `%USERPROFILE%/.cloudflared/ox64-tf.token`(⚠ 비밀, 레포 밖), 로그 = `%LOCALAPPDATA%/cloudflared/ox64-tf.log`. 로그인 시 HKCU Run `ox64TfTunnel` →
  `pythonw tf/tunnel.py`(창 없이 띄우고 죽으면 다시). tweb 자체는 그쪽 프로젝트의 HKCU Run `TradFiWeb1201`. **PC 가 꺼지면 /tf 는 "PC 연결 안 됨"**.
- **Cloudflare 쪽 자원**: 터널 `ox64-tf`(471a9d44-8173-49ae-8c05-80e24d53fe7d, `wrangler tunnel create`) · VPC 서비스 `ox64-tweb`(01a248c3-…, `tf/wrangler.toml`
  주석에 다시 만드는 명령) · Worker `ox64-tf`(**수동 배포** `cd tf && npx wrangler deploy` — Pages 의 `[[services]]` 가 이걸 가리키므로 먼저 있어야 한다).
  토큰을 다시 받으려면 API `GET /accounts/<id>/cfd_tunnel/<터널 id>/token`(wrangler 로그인 토큰으로 된다).
- **비용**: D1 0. 요청 수만 — 보는 동안 시간당 ~720~840건(상태 5초 = 720 + 거래 30초는 이력·기록 탭일 때만 + 자산 봉 1분은 자산 탭일 때만), 탭 숨기면 0(§6 표).
  10시간 보면 하루 요청 예산(9.5만)의 ~9%. 자산은 봉 300개씩(`equity?tf=3600&limit=300`, 왼쪽으로 옮기면 `before=` 로 더) — 예전 `since_ms=0` ~200KB 를 1분마다 받던 것은 없앴다(2026-12-21).
- 로컬 검증: `cd tf && npx wrangler dev --port 8790`(VPC 는 remote 라 로컬에서도 실제 터널을 탄다) + `npx wrangler pages dev dist --binding TF_VIEWERS=<로컬 uid>`
  (서비스 바인딩이 위 dev 에 붙는다, `[connected]`). 로컬 D1 에 아무 이름으로 로그인한 uid 를 넣으면 된다.

## 12. 백로그 (열린 항목)

> 완료된 작업 92건의 배경·수정 내용·검증 기록은 **[docs/HISTORY.md](docs/HISTORY.md)** 로 옮겼다.
> 규칙·불변식의 진실원본은 언제나 이 문서 본문(§2·§4·§6)이고, 이력은 "왜 그렇게 됐는지"를 되짚을 때만 연다.
> ⚠ **새 작업을 끝내면 완료 기록은 HISTORY.md 에 쓰고, 이 문서에는 앞으로 지켜야 할 규칙만 남긴다** —
> CLAUDE.md 는 매 세션 통째로 컨텍스트에 실리므로 이력이 쌓이면 그게 곧 매 세션의 고정 비용이 된다.

- [ ] 가상 코인 15종 이상 — 안전선은 14종(§4, 체결 계량 단가를 실측에 맞춘 뒤). 다음 벽은 **유휴 쓰기**(코인당 하루 ~1,600행 — 20종이면 한도의 1/3 이 사람 없이 나간다). 더 늘리려면 상태 커밋(분마다 1행)을 줄이는 구조부터(상태를 D1 밖에 — 유저 체결 가드와 함께 검토)
- [ ] (선택) 옛 1분 행 지우기 — 묶음 이전(2026-11-20 전) 봇 1분 행 ~34만 행·~50MB 는 90일 보관 규칙에서 **읽기만 숨기고 지우지 않았다**(지우는 데 쓰기 ~68만). DB 가 모자라질 때만 며칠에 걸쳐 시간 조각으로(§4 1분봉 보관 기간)
- [ ] 미니 RTS 확장(종족 추가, 유닛 다양화, 리플레이)
- [ ] 상자깡(§10) 확장 — 재료 카테고리 추가, 상자 Lv4 이상, 도감 완성 보상. ⚠ 무엇을 얹든 `npm run sim:crate` 로 naive 70%/optimal 110% 를 다시 맞출 것
- [ ] 원화 마켓 — 상장폐지 정산 규칙(마지막 가격으로 정산) · 예비 시세 소스(업비트, Cloudflare 에서 미검증) · 거래량 적은 코인의 레버리지 상한 · 심볼 추가(§4 원화 마켓)
- [ ] 펀딩비 반영
- [ ] 랭킹 새로고침 최적화(현재 5초 폴링 → 서버 캐시/집계)

## 13. XNova (xn.ox64.app, `functions/xn/`, 2026-12-22)

> 오픈소스 웹 전략 게임 XNova(PHP)를 이 PC 의 도커에서 돌려 ox64 에 로그인한 사람에게 연 것. 트레이딩과 무관하고 ox64 는 **입구**일 뿐 —
> 게임 소스·운영 방법은 `D:/Project/Reference/Game/xnova-main`(`deploy/README.md`).

```
브라우저·XNova 앱 → https://xn.ox64.app (Worker ox64-xn: 문 쿠키가 없으면 입구 화면)
        → 입구 화면이 https://ox64.app/xn/pass 를 부른다(Pages 함수: ox64 세션 확인 → 60초짜리 입장표) → /_enter 가 문 쿠키(24시간)로 바꾼다
        → 스킨·그림·css·js 는 Worker 정적 자산에서 바로, 화면은
        → Workers VPC 서비스 ox64-xnova → 터널 ox64-xn(도커 안 cloudflared) → 10.213.77.10:8080 PHP → MariaDB
```

- **⚠ 게임은 다른 출처(xn.ox64.app)에서만 돈다** — 옛 PHP 화면이라 CSP 에 `'unsafe-inline' 'unsafe-eval'` 이 필요하다. ox64.app 아래로 옮기면 게임의
  스크립트 구멍 하나가 곧 `/api/order`·`/tf` 를 부르는 구멍이 된다. CORS 로 xn.ox64.app 에 여는 것은 `/xn/pass` 하나뿐 — 다른 API 에 더하지 말 것.
- **⚠ `/xn` 에서 게임을 열지 말 것(틀로도, ox64 앱 안에서의 자동 이동으로도)** — `/xn` 은 ox64 앱의 범위(`/`) 안이다. 안드로이드는 앱 아이콘을 누르면 처음 화면이
  아니라 보던 화면을 다시 띄우므로, 여기서 게임을 열면 ox64 아이콘을 눌러도 게임이 나온다(2026-12-23 제보). 그래서 XNova 는 제 출처를 가진 **별도 앱**이고
  (`https://xn.ox64.app/manifest.webmanifest`, 앱 정보·아이콘·입구 화면은 게임 폴더에 있다), `/xn` 은 예전 주소로 온 사람을 보내 주는 안내 화면이다.
  ox64 앱 안이면 설치 방법만 보여 주고, 사람이 떠나면 `/` 로 돌아가 있는다. 범위가 겹치지 않으므로 /tf 와 달리 설치 순서는 상관없다.
- **입장표** = `uid.만료초.HMAC-SHA256("enter|uid|만료초")`. 비밀값 `XN_GATE_SECRET` 이 Pages 와 Worker 에 **같은 값**으로 있어야 한다(원본 = 게임 폴더
  `deploy/secrets/gate_secret`). 모양을 바꾸면 Worker(`deploy/worker/src/index.ts`)도 같이 바꿔 배포한다.
- Worker·터널·VPC 는 이 레포에 없다(게임 폴더에서 수동 배포). PC 나 Docker Desktop 이 꺼지면 게임 화면에 "게임 서버에 닿지 못했습니다"(502)가 나온다.
- **비용**: D1 0. 요청 = 문 쿠키가 끝날 때마다(하루 한 번) `/xn/pass` 1건 + 게임 화면을 누를 때마다 Worker 1건(하루 10만 건 한도를 ox64 와 나눠 쓴다, 한 사람 분당 240건에서 끊는다).
  그림·css·js 는 정적 자산이라 세지 않는다.
