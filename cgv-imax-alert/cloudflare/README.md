# Cloudflare Workers 버전

PC를 켜두지 않아도 Cloudflare 서버에서 **1분마다** CGV를 확인하고 텔레그램이나 ntfy로 알립니다. 무료 플랜으로 돌아갑니다. 예매나 결제는 하지 않습니다.

## 먼저 알아둘 점

- **이 Worker에서 CGV 조회가 될지는 배포해 봐야 압니다.** CGV 자체가 Cloudflare 뒤에 있고, 해외 클라우드 서버에서는 403 차단이 확인되었습니다. Worker는 Cloudflare 자기 네트워크에서 요청을 보내지만, CGV 설정이 이를 막을지는 미리 확인할 방법이 없었습니다.
- 막히면 우회하지 않습니다. "알리미 오류" 알림을 한 번 보내고, 그 뒤로는 10분에 한 번만 다시 시도합니다. 이렇게 되면 PC 버전(상위 폴더의 `cgv_alert.py`)을 집에서 돌려야 합니다.
- 무료 플랜 한도는 Cloudflare 문서 기준입니다.
  - cron은 계정당 5개까지입니다. 이 Worker는 1개를 씁니다.
  - 실행 1회당 외부 요청은 50개까지입니다. 이 Worker는 평소 3~6개, 10분마다 하는 전체 조회 때 21개 정도를 씁니다.
  - KV 쓰기는 하루 1,000회까지입니다. 그래서 상태가 바뀔 때만 저장하고, 좌석 수만 바뀐 경우는 3분에 한 번까지만 저장합니다.

## 배포 방법

1. Cloudflare에 무료로 가입합니다.
2. Node.js(LTS)를 설치합니다.
3. 터미널에서 이 폴더(`cgv-imax-alert/cloudflare`)로 이동해 설치하고 로그인합니다.
   ```bash
   npm install
   npx wrangler login
   ```
4. 상태 저장소(KV)를 만듭니다.
   ```bash
   npx wrangler kv namespace create STATE
   ```
   출력에 나온 `id` 값을 `wrangler.toml`의 `여기에_KV_ID` 자리에 넣습니다.
5. `wrangler.toml`의 `CONFIG` 안에 있는 `movNo`를 영화 번호로 바꿉니다. 영화 번호는 cgv.co.kr 예매 화면 주소에 있는 `movNo=` 숫자입니다.
6. 비밀값을 넣습니다. 명령을 실행하면 값을 입력하라고 나옵니다.
   ```bash
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_CHAT_ID
   # 또는 ntfy 를 쓸 경우
   npx wrangler secret put NTFY_TOPIC
   # (선택) 오픈 시각 통계 페이지 비밀번호
   npx wrangler secret put STATS_KEY
   ```
7. 배포합니다.
   ```bash
   npx wrangler deploy
   ```

## 배포 후 반드시 확인

```bash
npx wrangler tail
```

1~2분 기다리면 로그가 나옵니다.

- `첫 실행: 회차 N개 기준 저장`, 그 다음 `새 회차 0, 취소표 0`: 정상입니다.
- `CGV 가 거부: HTTP 403`이나 `HTML 응답`: CGV가 Cloudflare Worker를 막고 있는 것입니다. PC 버전을 쓰세요.

## 오픈 시각 통계

`STATS_KEY`를 설정했다면, 브라우저에서 `https://cgv-imax-alert.<내 서브도메인>.workers.dev/stats?key=<STATS_KEY>`를 열어보세요. 몇 시, 무슨 요일에 열렸는지 집계해서 보여줍니다. 감지 시각은 실제 오픈보다 최대 1분 늦을 수 있습니다.

## 테스트

```bash
npm test
```

가짜 CGV 응답과 가짜 KV로 감시 로직을 검사합니다. 실제 CGV에는 요청하지 않습니다.
