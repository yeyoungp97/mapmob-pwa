# MapMob — 모바일 앱처럼 쓰기

> **중요 안내 · 홈 화면 바로가기 삭제 전 백업해 주세요. 바로가기 삭제하면, 데이터가 사라져요**
>
> - 모든 생각·사진 데이터는 서버가 아니라 **지금 사용 중인 기기의 브라우저 안에만** 저장됩니다. (계정·클라우드 동기화 없음)
> - **[방법!]**
> - **아이폰(Safari → 홈 화면에 추가)**: 홈 화면 아이콘마다 저장 공간을 따로 쓰기 때문에 **아이콘을 지우면 그 안에 있던 생각·사진도 함께 삭제**되고, 다시 추가하면 **빈 상태**로 시작됩니다. Safari 브라우저 데이터와도 별도입니다.
> - **안드로이드(Chrome)**: 보통 브라우저 저장소를 함께 쓰지만, **사이트/앱 데이터를 삭제하거나 설치한 웹 앱을 제거하면** 생각·사진이 함께 사라질 수 있습니다.
> - **아이콘을 지우거나 기기를 바꾸기 전에**, 앱 안의 **내보내기(백업)** 기능(서랍 메뉴 → 설정 → **생각 내보내기**)으로 꼭 `.json` 파일로 저장해 두세요. 받은 파일은 **설정 → 생각 가져오기**에 넣으면 그대로 다시 쓸 수 있습니다.
> - 홈 화면에서 여는 웹 앱(PWA)으로 열면, 홈 화면에 들어올 때 이 내용을 **한 번 안내하는 팝업**이 뜹니다(아이폰·안드로이드 같은 문구). `확인`을 누르면 그 홈 화면 아이콘에서는 다시 뜨지 않습니다.

`MapMob Full`을 **서버 없이, 완전 0원 정적 웹 앱(PWA)**으로 올릴 수 있게 묶은 폴더입니다.
아이폰은 Safari → **홈 화면에 추가**, 안드로이드는 Chrome → **앱 설치**로 일반 앱처럼 열립니다.

## 이 폴더의 파일

| 파일 | 하는 일 |
| --- | --- |
| `index.html` | 앱 본체 (MapMob Full 최신본 기반, 상대 경로 `./`, Service Worker 등록 포함) |
| `manifest.webmanifest` | 앱 이름·아이콘·시작 주소·테마 색 |
| `sw.js` | 오프라인 캐시 (네트워크 우선 → 오프라인일 때 캐시) |
| `icons/icon-180.png` | iOS 홈 화면 아이콘 (180×180) |
| `icons/icon-192.png` | PWA 아이콘 (192×192) |
| `icons/icon-512.png` | PWA 아이콘 (512×512) |
| `icons/icon-512-maskable.png` | 안드로이드 적응형 아이콘 (512×512, 안전 영역 패딩) |

- **서버(Python/Flask) 없음**: 생각·설정은 브라우저 `localStorage`, 사진은 같은 브라우저의 `IndexedDB`(`mapmob-photos`)에 저장됩니다. 생각 원문·검색어·사진은 어디로도 전송되지 않습니다. `index.html`에 GA4 측정 ID가 설정되어 있으면 **익명 이용 이벤트**(버튼·흐름 이름과 횟수 구간 같은 작은 값)만 Google Analytics 4로 전송됩니다.
- **의견 링크(Tally)**: 왼쪽 서랍의 `개선 요청하기`(Send feedback)에 더해, 인사이트 카드를 펼친 목록 맨 아래에 작은 한 줄 `의견 남기기`(Share feedback) 링크가 있습니다. 둘 다 `https://tally.so/r/M15EQ8`을 새 탭으로 엽니다.
- 모든 경로가 `./` 상대 경로라서 `https://<아이디>.github.io/<저장소>/` 같은 **하위 경로에서도 그대로 동작**합니다.
- 올리기 전에 `PWA_DEPLOY/` 밖의 `miniapps/mapmob/`(스토어판)과 `miniapps/mapmob-full/`(피클 미니앱 원본)은 건드리지 않았습니다.

## 1) GitHub Pages — 무료 (공개 저장소)

1. github.com에서 **새 저장소(Public)** 를 만듭니다. 예: `mapmob`
2. 저장소 화면에서 **Add file → Upload files** 를 열고, 이 폴더 안의
   `index.html`, `manifest.webmanifest`, `sw.js`, `icons` 폴더를 그대로 드래그한 뒤 **Commit changes**.
3. 저장소 **Settings → Pages** → *Build and deployment* → Source **Deploy from a branch** →
   Branch **main** / **(root)** → **Save**.
4. 1~2분 뒤 `https://<github 아이디>.github.io/<저장소>/` 를 엽니다.

> 무료 GitHub Pages는 **Public 저장소**만 해당됩니다. Private 저장소의 Pages는 유료 플랜이 필요합니다.

## 2) Cloudflare Pages — 무료 (Git 없이 폴더 업로드)

1. `dash.cloudflare.com` 로그인 → **Workers & Pages → Create → Pages → Direct Upload**.
2. 프로젝트 이름을 정하고 이 폴더의 파일을 업로드한 뒤 **Deploy**.
3. `https://<프로젝트 이름>.pages.dev` 를 엽니다. (빌드 명령 없음, 정적 파일 그대로)

## 3) Vercel — 무료 (Hobby)

1. `vercel.com` → **Add New → Project** → 저장소를 연결하거나, 이 폴더에서 `npx vercel deploy --prod` 실행.
2. Framework Preset **Other**, Build Command 없음, Output Directory `.` 로 두고 배포.
3. `https://<프로젝트 이름>.vercel.app` 을 엽니다.

> 세 곳 모두 **https 주소**로 한 번 이상 열어야 홈 화면 설치와 오프라인 캐시(Service Worker)가 켜집니다.
> 로컬(`http://localhost:8000`)에서도 Service Worker가 동작합니다.

## 아이폰에서 홈 화면에 추가 (Safari)

1. Safari로 배포 주소를 엽니다.
2. 하단 **공유(↑)** 버튼을 누릅니다.
3. **홈 화면에 추가** → 이름이 `MapMob` 인지 확인 → **추가**.
4. 홈 화면의 MapMob 아이콘으로 열면 주소창 없는 전체 화면 앱처럼 열리고, 오프라인에서도 실행됩니다.

## 안드로이드에서 앱 설치 (Chrome)

1. Chrome으로 배포 주소를 엽니다.
2. 오른쪽 위 **⋮** 메뉴 → **앱 설치**(또는 **홈 화면에 추가**) → **설치**.
3. 홈 화면/앱 목록의 MapMob 아이콘으로 엽니다.

## 데이터·백업·업데이트

- 데이터는 **기기·브라우저마다 따로** 저장됩니다(계정·동기화 없음). 다른 기기에서 열면 빈 지도로 시작합니다.
- 브라우저의 **사이트 데이터 삭제**로 생각과 사진이 모두 지워집니다. 아이폰은 **홈 화면 아이콘을 지워도** 그 아이콘의 저장 공간에 있던 생각·사진이 함께 지워집니다. 옮기거나 남기려면 **설정 → 생각 내보내기**로 `.json` 파일을 받아 두세요.
- 앱을 고쳐 `index.html`을 다시 올리면, 다음 방문 때 새 버전이 표시됩니다(네트워크 우선, 오프라인일 때만 캐시 사용).
- 이 배포판의 9조항 개인정보 처리방침은 서버 없는 로컬 저장(IndexedDB) + Google Analytics 4 익명 이용 통계 기준으로 문구가 맞춰져 있습니다.

## 익명 이용 통계 (GA4) — 켜기/끄기

- 측정 ID는 `index.html`의 `<script data-ga4>` 안 **`const GA4_MEASUREMENT_ID = 'G-TKH7QND9YK';`** 한 줄에 있습니다(현재 GA4 직접 태그 `G-TKH7QND9YK` 연결됨. GTM 컨테이너 `GTM-…`가 아님).
- 이 값을 `''`로 비우면 외부 스크립트를 아예 불러오지 않아 요청 0건·에러 0건으로 통계가 꺼집니다.
- 값이 들어 있으면 `https://www.googletagmanager.com/gtag/js?id=G-TKH7QND9YK`를 불러오고 `anonymize_ip: true`, `allow_google_signals: false`, `allow_ad_personalization_signals: false`로 동작합니다.
- 이벤트는 화이트리스트(`mmTrack`)를 통과한 이름과 값만 전송합니다: 이벤트 이름, 횟수 구간(`0`·`1-3`·`4+`), 사진 첨부 여부(true/false), 입력 모드(`auto`·`sentence`·`paragraph`), 화면 언어(`ko`·`en`), 색상 톤, 화면 이동 `from → to` 같은 비식별 값뿐이며 **메모 원문·검색어·사진·이메일은 절대 전송하지 않습니다.**
- `sw.js`(v2)는 `googletagmanager.com`·`google-analytics.com` 요청을 캐시하지 않고 네트워크로만 통과시킵니다.

## 로컬에서 미리 보기

```bash
# 이 폴더 안에서
python3 -m http.server 8000
# → http://localhost:8000/

# 상위 폴더(PWA_DEPLOY)에서 하위 경로로 시험
python3 -m http.server 8000
# → http://localhost:8000/mapmob/
```
