<div align="center">

# OpenStreamGrid

**하나의 라이브 스트림, 함께 나누는 전송.**

기존 HLS 스트림에 피어 전송을 더하고, 필요할 때 Origin으로 전환합니다.

[![CI](https://github.com/mytrashcan/OpenStreamGrid/actions/workflows/ci.yml/badge.svg)](https://github.com/mytrashcan/OpenStreamGrid/actions/workflows/ci.yml) [![Latest release](https://img.shields.io/github/v/release/mytrashcan/OpenStreamGrid?color=0d9488)](https://github.com/mytrashcan/OpenStreamGrid/releases/latest) [![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-417e38?logo=nodedotjs&logoColor=white)](package.json) [![Docker images](https://github.com/mytrashcan/OpenStreamGrid/actions/workflows/docker-publish.yml/badge.svg)](https://github.com/mytrashcan/OpenStreamGrid/actions/workflows/docker-publish.yml) [![MIT License](https://img.shields.io/badge/License-MIT-64748b)](LICENSE)

[**시작하기**](#퀵-스타트) · [**브라우저 SDK**](#무설치-브라우저-peer) · [**문서**](#문서-링크) · [**릴리스**](https://github.com/mytrashcan/OpenStreamGrid/releases/latest)

[English](README.md) · [한국어](README.ko.md)

<br>

<img src="docs/images/delivery-grid.svg" width="100%" alt="시청자 A, B, C가 검증된 세그먼트를 공유하고 필요할 때 Origin 또는 CDN에서 받는 개념도">

<sub>피어끼리 검증된 세그먼트를 공유하고, 필요할 때 Origin/CDN에서 받습니다.</sub>

</div>

<br>

| 함께 나누는 전송 | 재생 기한에 맞춘 폴백 | 기존 환경과 연동 |
| :--- | :--- | :--- |
| 시청자가 캐시한 세그먼트를 HTTP/WebRTC로 공유합니다. | 피어가 없거나 느리면 Origin/CDN으로 전환합니다. | HLS · CMAF · Hls.js · Shaka Player · Video.js |

<details>
<summary><strong>전송 방식 자세히 보기</strong> — 무결성 검증과 LL-HLS 지원 범위</summary>

## 프로젝트 소개

OpenStreamGrid는 MPEG-TS(`.ts`) 또는 CMAF/fMP4(`.m4s`) 세그먼트를 쓰는 HLS 스트리밍 서비스에 피어 기반
세그먼트 전송을 추가합니다. 같은 라이브 방송을 시청하는 클라이언트가 이미
받은 영상 세그먼트를 서로 공유하므로 Origin 서버와 CDN의 전송량을 줄일 수
있습니다.

피어는 미디어 세그먼트를 공유하고 SHA-256으로 검증하며, fMP4 init 세그먼트와
플레이리스트는 항상 Origin 또는 CDN에서 받습니다. LL-HLS에서는 부분
세그먼트(partial segment)를 Origin에서 받고 완성된 세그먼트만 공유합니다. 부분
세그먼트 자체의 공유는 로드맵 항목입니다. `assembleLowLatencySegments`를 켜면
라이브 엣지의 시청자도 부분 세그먼트로 조립·검증한 완성 세그먼트를 공유합니다.

P2P 전송이 불가능하거나 재생 기한 안에 완료되지 않으면 즉시 Origin/CDN으로
전환합니다. 따라서 피어가 접속을 종료하거나 응답이 느려져도 재생 경로를
유지합니다.

> OpenStreamGrid는 완전한 라이브 스트리밍 플랫폼이 아닙니다. 기존 인코더,
> Origin, CDN, 플레이어에 결합하는 독립적인 영상 전송 미들웨어입니다.

</details>

## 피어를 기다리면 재생 기한을 넘기는 경우

16번 세그먼트의 전송 기한은 **500ms**였습니다. 기존 Node 스케줄러는 피어를 먼저 시도한 뒤
Origin에서 받아 **779ms**가 걸렸습니다. 남은 시간을 고려한 스케줄러는 처음부터 Origin에 요청해
**422ms** 만에 전송을 마쳤습니다.

같은 요청 400건을 두 정책으로 시뮬레이션한 결과, 기한을 넘긴 요청은 **60건에서 0건**으로
줄었습니다. 그만큼 Origin 의존도는 높아졌습니다. 피어가 전송을 완료한 요청의 비율은
**77.5%에서 63.75%**로 낮아졌습니다. 고정 시드로 재현한 실험이며 실제 서비스의 대역폭 절감률을 측정한 값은 아닙니다.

[**인터랙티브 리포트 다운로드**](benchmarks/scheduler-lab/results/mixed-workload_phase3-mixed-2026_2026-07-26T12-18-08Z/report.html) · [실험 재현 방법](benchmarks/scheduler-lab/README.md#run)

GitHub에서 HTML 파일을 내려받아 브라우저로 열면 됩니다. Node 또는 Browser를 선택하고
격자의 칸을 누르면 같은 요청을 두 정책이 어떻게 처리했는지 비교할 수 있습니다.

[![요청 400건의 결과와 16번 세그먼트의 처리 시간을 비교한 화면](docs/images/scheduler-lab.png)](benchmarks/scheduler-lab/results/mixed-workload_phase3-mixed-2026_2026-07-26T12-18-08Z/report.html)

## 퀵 스타트

[Docker Compose v2](https://docs.docker.com/compose/)가 설치된 환경에서 다음
명령 하나로 Tracker, 테스트 Origin, 피어 2개를 실행할 수 있습니다.

```bash
git clone --branch v0.7.0 --depth 1 https://github.com/mytrashcan/OpenStreamGrid.git
cd OpenStreamGrid
docker compose up --build --detach
docker compose ps
```

| 서비스 | 로컬 주소 |
| --- | --- |
| 모니터링 대시보드 | <http://localhost:7070/dashboard> |
| Tracker 상태 확인 | <http://localhost:7070/health> |
| HLS 마스터 플레이리스트 | <http://localhost:8080/hls/stream.m3u8> |
| Peer A / Peer B | <http://localhost:9091> / <http://localhost:9092> |

Compose 스택은 FFmpeg 테스트 패턴으로 라이브 HLS 스트림을 생성합니다. 피어는
정상 기동 후 검증된 세그먼트를 교환하며, P2P 요청이 실패하거나 느리면
Origin으로 폴백합니다. 종료할 때는 `docker compose down`을 실행하세요.

## 릴리스 상태

현재 안정 릴리스는
[OpenStreamGrid v0.7.0](https://github.com/mytrashcan/OpenStreamGrid/releases/tag/v0.7.0)입니다.
Tracker 시그널링이 시청자 수에 선형으로 확장되어 Tracker 하나가 한 방송의 피어
4000개를 코어 절반 이하로 처리하고, LL-HLS 시청자가 파트로 조립한 세그먼트를
공유하며, 기존 Origin용 사이드카 작성기와 Node 피어의 멀티 variant 플레이리스트
지원, 악의적인 클라이언트에 대한 Tracker·피어 보안 강화, 운영자용 알림과 보안
지표가 추가되었습니다. 검증된 Origin 폴백은 최종 안전 경계로 유지됩니다. 재현 가능한 배포에는 릴리스 태그를 사용하고, 업그레이드
전에는 [릴리스 노트](RELEASE_NOTES.md)를 확인하세요. 전체 변경 내역은
[변경 이력](CHANGELOG.md)에 정리되어 있습니다.

<details>
<summary><strong>컨테이너 이미지와 SDK 빌드</strong> — 배포 태그 및 패키지 안내</summary>

운영 배포용 컨테이너 이미지는 GHCR에 게시됩니다.

| 구성 요소 | 이미지 |
| --- | --- |
| Tracker | `ghcr.io/mytrashcan/openstreamgrid-tracker:v0.7.0` |
| Origin | `ghcr.io/mytrashcan/openstreamgrid-origin:v0.7.0` |
| Node Peer | `ghcr.io/mytrashcan/openstreamgrid-peer:v0.7.0` |

이미지는 `linux/amd64`와 `linux/arm64`용으로 빌드되고 `vX.Y.Z`와 `X.Y.Z` 두
형식의 태그로 게시됩니다(v0.6.1부터; 이전 릴리스는 `linux/amd64`, `vX.Y.Z` 태그만 제공).
운영 환경에서는 변경되지 않는 버전 태그를 사용하세요. `latest` 태그는 평가용으로
제공합니다. 브라우저 SDK는 CI에서 빌드와 npm 게시 dry-run까지 검증하지만 아직
npm 레지스트리에는 게시하지 않았습니다. 최초 게시 전까지는 태그가 지정된 소스를
받아 다음 명령으로 빌드해 사용하세요.

```bash
npm ci --prefix sdk
npm run build --prefix sdk
```

</details>

## 아키텍처 개요

<details>
<summary><strong>구성 요소와 데이터 흐름</strong> — Origin, Tracker, Node Peer, 브라우저 SDK</summary>

```text
                         HTTPS / API 키
  인코더 ──► Origin ─────────────────────────► Tracker + SQLite WAL
     │          │                                  │  │
     │          ├── HLS 화질별 스트림              │  ├── REST + WebSocket
     │          └── SHA-256 해시 파일              │  └── 대시보드 + SSE
     │                                             │
     │                   피어 탐색 / 통계 ─────────┘
     │
     └──────────────────────── CDN / Origin 폴백
                                      │
                           ┌───────────┴───────────┐
                           ▼                       ▼
                       Node Peer A ◄──────────► Node Peer B
                           │       HTTP/WebRTC     │
                           │       STUN/TURN       │
                           ▼                       ▼
                       세그먼트 캐시          세그먼트 캐시
                           │                       │
                           └──── Hls.js 브라우저 SDK ┘
```

- **Origin 서버**는 FFmpeg로 HLS 플레이리스트와 세그먼트, SHA-256 해시 파일을
  생성하고 제공합니다.
- **Tracker**는 방송과 피어 상태, 세그먼트 보유 정보, 통계, WebSocket
  시그널링을 관리합니다.
- **Node Peer**는 세그먼트를 캐시하고 제한된 대역폭으로 다른 피어에 제공하며,
  최적의 전송 경로를 선택합니다.
- **브라우저 SDK**는 Hls.js 로더와 결합해 브라우저에서도 하이브리드 전송을
  사용할 수 있게 합니다.

</details>

## 스케줄링

<details>
<summary><strong>스케줄러 정책</strong> — 피어 선택과 사용자 정의 스케줄러</summary>

OpenStreamGrid는 공통 `SegmentScheduler` 계약과 실행 환경별 기본 정책을
사용합니다. Node Peer의 `WeightedScoreScheduler`는 장기간 수집한 지연 시간,
성공률, 업로드 대역폭, 신뢰 점수를 조합합니다. 브라우저 SDK의
`TrustLatencyProbeScheduler`는 Tracker의 현재 스냅샷을 신뢰 점수, 지연 시간
순으로 정렬한 뒤 최대 세 Peer를 병렬 탐색합니다. 브라우저 재생 세션은 Node
Peer보다 지속적인 품질 이력이 적기 때문에 두 정책을 의도적으로 구분합니다.

애플리케이션은 Node fetcher 또는 브라우저 SDK의 `scheduler` 옵션으로 사용자
정의 스케줄러를 주입할 수 있습니다. 브라우저 결정은 `scheduler_decision` SDK
이벤트로 관찰할 수 있습니다. 어떤 정책을 사용하더라도 P2P를 사용할 수 없거나
계획이 Origin을 선택하면 전송 계층의 Origin/CDN 폴백이 최종 기준입니다.

</details>

## 주요 기능

<details>
<summary><strong>전체 기능 보기</strong> — 전송, 검증, 자원 제한, 운영 도구</summary>

- HTTP/WebRTC 기반 P2P 전송과 즉시 Origin 폴백
- Hls.js, Shaka Player, Video.js 10(또는 hls.js를 직접 만드는 플레이어) 연동.
  LL-HLS 스트림도 재생하며 부분 세그먼트는 Origin에서 받음
- 기존 Origin 지원: 사이드카 작성기가 임의 패키저의 HLS 출력에 피어 검증용
  SHA-256 파일을 추가
- 방송·Tracker당 수천 명 규모: 인벤토리 배치와 제한된 이웃 뷰로 시그널링이
  시청자 수에 선형으로 증가
- HLS 다중 채널 격리와 세 가지 ABR 화질 생성
- WebSocket 실시간 피어 탐색 및 시그널링
- 지연 시간, 성공률, 업로드 대역폭, 신뢰 점수 기반 피어 선택
- 병렬 다운로드, 중복 요청 병합, TTL 기반 LRU 세그먼트 캐시
- SHA-256 무결성 검증과 실패 피어 신뢰도 차감
- 업로드 속도 및 동시 연결 수 제한
- 관리자 API 키와 단기 피어 세션 인증, STUN/TURN 설정
- SQLite WAL 영속화와 실시간 대시보드, SSE, Prometheus 메트릭(시그널링 양,
  이벤트 루프 지연 포함)
- Helm 차트의 Grafana 대시보드와 Prometheus Operator `ServiceMonitor`
- Docker Compose 통합 테스트, 부하 테스트, Kubernetes/Helm 배포 파일

</details>

## 무설치 브라우저 Peer

Hls.js SDK를 적용한 시청자는 페이지에 접속하는 즉시 WebRTC Peer로
참여합니다. SDK가 Tracker 등록, 검증된 세그먼트 캐시, 보유 세그먼트 광고,
DataChannel 업로드, 트래픽 보고, 재생 종료 시 등록 해제를 자동으로
처리합니다. 시청자가 EXE나 크롬 확장 프로그램을 설치할 필요가 없습니다.

다음 예제는 번들러가 로컬에서 빌드한 `@openstreamgrid/sdk` 패키지를 해석하도록
설정한 환경을 기준으로 합니다.

```ts
import Hls from "hls.js";
import { OpenStreamGridHlsPlugin } from "@openstreamgrid/sdk";

const hls = new Hls();
const plugin = new OpenStreamGridHlsPlugin({
  trackerUrl: "https://stream.example.com",
  broadcastId: "live",
  originBaseUrl: "https://stream.example.com/hls",
  maxUploadBitrate: 1_000_000,
  maxUploadConnections: 3,
  iceServers: [
    { urls: "stun:stun.example.com:3478" },
    {
      urls: "turns:turn.example.com:5349",
      username: "viewer",
      credential: "short-lived-credential",
    },
  ],
});
plugin.attach(hls);
hls.loadSource("https://stream.example.com/hls/stream.m3u8");
hls.attachMedia(document.querySelector("video")!);
```

TURN 자격증명을 시청자 코드에 넣는 대신 트래커에 `TURN_URLS`와
`TURN_SHARED_SECRET`을 설정하세요. 그러면 각 피어가 세션과 함께 단기 TURN
자격증명을 받고, SDK가 이를 `iceServers`에 추가하며, 세션과 함께 갱신됩니다.

수신 전용 재생은 `peerParticipation: false`로 설정할 수 있습니다. 네이티브
에이전트나 크롬 확장 프로그램은 관리형 환경의 전용 Seed Peer에는 유용하지만,
일반 시청자 경로에는 필요하지 않습니다.

브라우저 Peer는 등록 시 신원이 제한된 단기 세션을 자동으로 발급받습니다.
시청자 코드에 `TRACKER_API_KEY`를 전달하거나 포함하지 말고, 관리자 키는 신뢰할
수 있는 Origin과 운영 구성 요소에서만 사용하세요.

<details>
<summary><strong>다른 플레이어 연동</strong> — Shaka Player와 Video.js</summary>

### Shaka Player

`OpenStreamGridShakaPlugin`은 같은 전송 코어를 Shaka Player에 연결합니다.
HTTP(S) 스킴 플러그인을 등록해서 미디어 세그먼트 요청은 그리드를 거치고, 그 밖의
요청은 Shaka의 fetch 플러그인을 사용합니다.

```ts
import shaka from "shaka-player";
import { OpenStreamGridShakaPlugin } from "@openstreamgrid/sdk";

const plugin = new OpenStreamGridShakaPlugin({
  trackerUrl: "https://stream.example.com",
  broadcastId: "live",
  originBaseUrl: "https://stream.example.com/hls",
});
plugin.attach(shaka);
const player = new shaka.Player();
await player.attach(document.querySelector("video")!);
await player.load("https://stream.example.com/hls/stream.m3u8");
```

옵션은 Hls.js 플러그인과 같습니다. Shaka의 스킴 플러그인은 전역이므로 페이지당
인스턴스 하나만 연결하고, `detach()`를 호출하면 Shaka의 fetch 플러그인이
복원됩니다. Shaka는 네트워크 플러그인에 재생 위치를 알려 주지 않으므로, 어댑터는
요청의 재시도·정체(stall) 제한 시간에서 기한을 계산합니다. 피어는 그 예산의 앞부분만
쓰고, Shaka가 요청을 중단하기 전에 Origin을 사용합니다.

### Video.js 10 등 hls.js를 직접 만드는 플레이어

Video.js 10의 `<hlsjs-video>`처럼 hls.js를 직접 생성하는 플레이어에는 그리드의
로더를 hls.js 설정으로 넘깁니다. hls.js 기본 로더로 `hlsJsConfig()`를 호출하고,
그 결과를 플레이어가 hls.js 옵션을 받는 곳에 넣으세요.

```ts
import "@videojs/html/media/hlsjs-video";
import { Hls } from "@videojs/hlsjs-video";
import { OpenStreamGridHlsPlugin } from "@openstreamgrid/sdk";

const grid = new OpenStreamGridHlsPlugin({
  trackerUrl: "https://stream.example.com",
  broadcastId: "live",
  originBaseUrl: "https://stream.example.com/hls",
});
const video = document.querySelector("hlsjs-video")!;
video.source = {
  src: "https://stream.example.com/hls/stream.m3u8",
  // 네이티브 HLS 재생은 hls.js와 그리드를 거치지 않습니다.
  preferPlayback: "mse",
  engine: { hlsJs: grid.hlsJsConfig(Hls.DefaultConfig.loader) },
};
```

플레이어가 hls.js를 만든 뒤(Video.js 10에서는 `video.engine`) `grid.attach()`에
넘기면 재생 위치를 기준으로 스케줄링합니다. 플레이어가 hls.js를 다시 만들면 다시
연결하세요. `grid.detach()`로 그리드를 멈춥니다. 브라우저 E2E가 이 방식으로
Video.js 10.0.1을 재생합니다.

</details>

## 기존 Origin과 함께 사용하기

<details>
<summary><strong>SHA-256 사이드카 설정</strong> — 기존 패키저와 화질별 파일 이름</summary>

피어는 공유되는 모든 세그먼트를 옆에 있는 `<segment>.sha256` 사이드카
(`<16진수 다이제스트>  <세그먼트 이름>`)로 검증합니다. 번들 Origin은 사이드카를
직접 쓰고, 다른 패키저를 쓴다면 HLS 출력 디렉터리를 가리키는 사이드카 작성기를
함께 실행하세요.

```bash
# 소스에서 (먼저 npm run build)
node origin/dist/sidecars.js /var/www/hls
# 또는 v0.7.0 이상의 Origin 이미지로(이전 이미지에는 작성기가 없습니다).
# 이미지는 root가 아닌 사용자로 실행되므로 --user로 호스트 디렉터리에 쓸 수 있게
# 하세요
docker run --rm --user "$(id -u):$(id -g)" -v /var/www/hls:/hls \
  <origin image> origin/dist/sidecars.js /hls
```

세그먼트가 미디어 플레이리스트에 나타난 뒤에만 해시하므로 패키저가 아직 쓰는
중인 세그먼트는 해시하지 않으며, 세그먼트가 지워진 사이드카는 함께 지웁니다.
`--once`는 한 번만 실행하고, `--interval <ms>`는 새 세그먼트를 찾는 주기(100~60000, 기본
1000)입니다. 사이드카는 세그먼트와 같은 위치에서 제공하거나 SDK의
`hashUrlResolver`로 위치를 지정하세요.

가능하면 화질마다 세그먼트 파일 이름을 다르게 지으세요(예: 화질 디렉터리마다
`segment_000123.ts`가 아니라 `720p_000123.ts`). Node 피어는 세그먼트를 파일
이름으로 알리므로, 이름이 겹치면 한 화질을 보는 브라우저가 다른 화질의 세그먼트를
가진 Node 피어를 고를 수 있습니다. 검증이 이를 걸러내지만 요청이 낭비되고 그
피어의 신뢰 점수가 떨어집니다. 번들 Origin은 화질 간에 이름이 같으므로(FFmpeg는
화질 이름을 디렉터리나 파일 이름 중 한 곳에만 허용합니다) Node 피어를 시청자가
가장 많은 화질에 두세요.

</details>

## API 요약

Tracker 리소스는 `/api/v1` 아래에 있습니다. 관리 요청은 `X-API-Key`를
사용하며, Prometheus 같은 수집기는 같은 키를 `Authorization: Bearer <key>`로 보낼 수 있습니다. 피어 참여 응답의 세션 토큰은 이후 REST 요청의 Bearer 토큰과
WebSocket의 `sessionToken` 쿼리로 사용합니다.

<details>
<summary><strong>엔드포인트 목록 보기</strong> — REST, WebSocket, 메트릭</summary>

| 메서드 | 경로 | 설명 |
| --- | --- | --- |
| `GET` | `/health` | Tracker 준비 상태 확인 |
| `GET` | `/dashboard` | 모니터링 UI 열기 |
| `GET` | `/metrics` | Prometheus 메트릭 조회 |
| `GET` | `/ws` | WebSocket 시그널링 연결 |
| `GET` | `/api/v1/stats` | 전체 트래픽 통계 조회 |
| `GET` | `/api/v1/stats/events` | 실시간 통계 SSE 구독 |
| `POST` | `/api/v1/broadcasts` | 방송 등록 또는 갱신 |
| `GET` | `/api/v1/broadcasts` | 방송 목록 조회 |
| `GET` | `/api/v1/broadcasts/:id` | 방송 상세 정보와 피어 조회 |
| `DELETE` | `/api/v1/broadcasts/:id` | 방송 등록 해제 |
| `GET` | `/api/v1/broadcasts/:id/stats` | 방송별 트래픽 통계 조회 |
| `POST` | `/api/v1/broadcasts/:id/peers` | 방송에 피어 참여 |
| `GET` | `/api/v1/broadcasts/:id/peers` | 피어 목록 조회 (`?segment=` 지원) |
| `DELETE` | `/api/v1/broadcasts/:id/peers/:peerId` | 피어 참여 종료 |
| `POST` | `/api/v1/broadcasts/:id/peers/:peerId/segments` | 보유 세그먼트 보고 |
| `PUT` | `/api/v1/broadcasts/:id/peers/:peerId/heartbeat` | 피어 상태 갱신 |
| `POST` | `/api/v1/broadcasts/:id/peers/:peerId/stats` | 피어 트래픽 통계 보고 |
| `POST` | `/api/v1/broadcasts/:id/peers/:peerId/reports` | 피어 실패 보고 |

요청·응답 스키마와 상태 코드, WebSocket 메시지는
[API 레퍼런스](API_REFERENCE.md)를 참고하세요.

</details>

## 환경 변수 참조

모든 서비스(Tracker, Origin, 사이드카 작성기, Node 피어)는 JSON 로그를 출력하며,
`LOG_LEVEL`(`info`, `warn`, `error`, 기본 `info`)을 지정하면 그보다 낮은 수준의
로그를 생략합니다.

<details>
<summary><strong>Tracker</strong> — 설정 및 기본값</summary>

### Tracker

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `PORT` | `7070` | HTTP 수신 포트 |
| `HOST` | `0.0.0.0` | 수신 주소 |
| `STALE_PEER_MS` | `30000` | 비활성 피어 만료 시간(ms) |
| `STORE_TYPE` | `sqlite` | 저장소 유형: `sqlite` 또는 `memory` |
| `DB_PATH` | `./data/tracker.db` | SQLite 데이터베이스 경로 |
| `TRACKER_API_KEY` | 미설정 | 방송 관리·모니터링용 관리자 키. 필수. 저장소에 공개된 데모 키 `openstreamgrid-local-admin`은 루프백에서만 허용 |
| `TRACKER_ALLOW_ANONYMOUS_ADMIN` | 미설정 | `true`로 두면 로컬 개발용으로 `TRACKER_API_KEY` 없이 실행. 트래커에 닿는 모든 클라이언트가 관리자 권한을 가짐. 루프백 바인드(`HOST` 또는 `TRACKER_PUBLISHED_BIND`)에서만 허용되며 `TRUST_PROXY_HOPS`와 함께 쓰면 거부 |
| `TRACKER_PUBLISHED_BIND` | `HOST` | 포트가 `HOST`와 다른 주소로 공개될 때 그 주소 (`docker-compose.yml`이 `TRACKER_BIND`에서 설정) |
| `PEER_SESSION_SECRET` | 프로세스별 임의 값 | 32바이트 이상의 피어 세션 서명 키 (배포 시 명시 필수) |
| `PEER_SESSION_TTL_MS` | `3600000` | 피어 세션 수명(ms) |
| `RATE_LIMIT_RPS` | `100` | 클라이언트별 초당 지속 요청 한도 |
| `RATE_LIMIT_BURST` | `200` | 클라이언트별 순간 요청 버스트 한도 |
| `MAX_PEERS_PER_BROADCAST` | `500` | 방송별 최대 활성 피어 수 |
| `TRACKER_WS_ALLOWED_ORIGINS` | 미설정 | 브라우저에서 `/ws` 연결을 허용할 http(s) origin 목록(쉼표 구분); 그 밖의 브라우저 origin은 403으로 거부. Node 피어처럼 `Origin` 헤더가 없는 연결은 유효한 피어 세션만 있으면 허용 |
| `TRACKER_WS_MAX_CONNECTIONS_PER_IP` | `20` | 클라이언트 주소당 동시 `/ws` 연결 수. 많은 시청자가 하나의 NAT 주소를 공유하면 늘리세요 |
| `TRACKER_NEIGHBOR_VIEW_SIZE` | `64` | SDK와 Node 피어 각각에 알려 주는 피어 수(`neighbor_view`). 시청자가 이 수 이하면 모두를 보고, `0`이면 모든 클라이언트에 전체 시청자를 보냅니다 |
| `TRUST_PROXY_HOPS` | `0` | 트래커 앞단의 신뢰하는 리버스 프록시 수. 설정하면 클라이언트별 제한이 프록시가 `X-Forwarded-For`에 기록한 클라이언트 주소를 사용합니다. Ingress나 TLS 프록시 하나 뒤에서는 `1` |
| `TURN_URLS` | 미설정 | 피어 참여 응답에 단기 자격증명과 함께 내려줄 `turn:`/`turns:` URI 목록(쉼표 구분). 브라우저와 Node 피어가 ICE 서버에 추가해 사용 |
| `TURN_SHARED_SECRET` | 미설정 | TURN 서버 공유 비밀(coturn `static-auth-secret`, 16바이트 이상). `TURN_URLS`와 함께 필수 |

</details>

<details>
<summary><strong>Origin</strong> — 설정 및 기본값</summary>

### Origin

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `PORT` | `8080` | Origin 수신 포트 |
| `HOST` | `0.0.0.0` | 수신 주소 |
| `TRACKER_URL` | `http://tracker:7070` | Tracker 기본 URL |
| `TRACKER_API_KEY` | 미설정 | Tracker 등록에 사용할 API 키 |
| `BROADCAST_ID` | `live` | 기본 방송/채널 ID |
| `MULTI_STREAM_COUNT` | `1` | 생성할 테스트 채널 수 |
| `PUBLIC_ORIGIN_URL` | `http://origin:<PORT>` | 클라이언트에 알릴 Origin URL |
| `HLS_DIRECTORY` | `/tmp/openstreamgrid-hls` | 생성된 HLS 파일 디렉터리 |
| `SEGMENT_DURATION_SECONDS` | `2` | HLS 목표 세그먼트 길이(초) |
| `HLS_SEGMENT_TYPE` | `mpegts` | `.ts` 세그먼트는 `mpegts`, CMAF/fMP4(`.m4s`와 렌디션별 init 세그먼트)는 `fmp4` |
| `PLAYLIST_SIZE` | `8` | 미디어 플레이리스트별 유지 세그먼트 수 |
| `HLS_PARTS_PER_SEGMENT` | `0` | 테스트 전용: 마지막 세 MPEG-TS 세그먼트를 이 개수의 LL-HLS 부분 세그먼트(`EXT-X-PART`)로 나열하고 완성된 세그먼트의 패킷 단위 조각으로 제공. 플레이어와 SDK의 LL-HLS 경로를 시험하며, 세그먼트 완성 뒤에만 나열하므로 지연 이득은 없음 |
| `HASH_INTERVAL_MS` | `250` | 해시 파일 탐색 주기(ms) |
| `FFMPEG_PATH` | `PATH`의 `ffmpeg` | FFmpeg 실행 파일 경로 |

</details>

<details>
<summary><strong>Node Peer</strong> — 설정 및 기본값</summary>

### Node Peer

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `TRACKER_URL` | `http://tracker:7070` | Tracker 기본 URL |
| `TRACKER_API_KEY` | 미설정 | 선택적 관리자 키. 일반 피어 트래픽은 발급된 세션 토큰 사용 |
| `BROADCAST_ID` | `live` | 참여할 방송 ID |
| `ORIGIN_URL` | 필수 | 화질별 디렉터리 또는 `.m3u8` URL. 멀티 variant 플레이리스트면 화질 하나를 따라감 |
| `RENDITION` | 최저 대역폭 | 멀티 variant 플레이리스트에서 따라갈 화질의 디렉터리 또는 파일 이름(예: `med`) |
| `PEER_ADDRESS` | 필수 | 외부에 알릴 `http://host:port` 주소 |
| `PEER_ID` | 호스트 이름 | 피어 식별자 |
| `UPLOAD_HOST` | `0.0.0.0` | 업로드 서버 바인드 주소 |
| `CACHE_SIZE` | `512MB` | 최대 세그먼트 캐시 크기 |
| `CACHE_TTL_MS` | `300000` | 캐시 항목 절대 수명(ms) |
| `MAX_UPLOAD_SPEED` | `1Mbps` | 토큰 버킷 업로드 비트 전송률 |
| `MAX_CONNECTIONS` | `3` | 동시 피어 업로드 수 |
| `MAX_PARALLEL_DOWNLOADS` | `3` | 동시 세그먼트 다운로드 수 |
| `PLAYLIST_POLL_MS` | `500` | HLS 플레이리스트 조회 주기(ms) |
| `P2P_TIMEOUT_MS` | `2000` | 피어 요청 제한 시간(ms) |
| `WEBRTC_ENABLED` | `true` | HTTP보다 WebRTC를 먼저 시도할지 여부 |
| `STUN_SERVER` | 공개 Google STUN | `stun:` 또는 `stuns:` ICE 서버 URL |
| `TURN_SERVER` | 미설정 | `turn:` 또는 `turns:` 릴레이 URL |
| `TURN_USERNAME` | 미설정 | TURN 사용자 이름 |
| `TURN_CREDENTIAL` | 미설정 | TURN 인증 정보 |

주요 피어 설정에는 같은 이름의 CLI 옵션도 제공되며,
`node peer/dist/client.js --help`로 목록을 볼 수 있습니다.

</details>

<details>
<summary><strong>브라우저 SDK</strong> — 설정 및 기본값</summary>

### 브라우저 SDK

| 옵션 | 기본값 | 설명 |
| --- | --- | --- |
| `peerParticipation` | `true` | 무설치 브라우저 Peer 등록 및 업로드 |
| `iceServers` | 공개 Google STUN | NAT 통과에 사용할 STUN/TURN 서버 |
| `maxUploadBitrate` | `1000000` | 브라우저 업로드 비트 전송률 제한 |
| `maxUploadConnections` | `3` | 동시 브라우저 DataChannel 업로드 수 |
| `peerTimeoutMs` | `3000` | Peer 요청 및 협상 제한 시간 |
| `maxCacheBytes` | `100 MB` | 브라우저 세그먼트 캐시 한도 |
| `hashUrlResolver` | 인접 `.sha256` | 서명·쿼리 URL을 고려한 해시 파일 주소 구성 함수 |
| `assembleLowLatencySegments` | `false` | LL-HLS: 플레이리스트에 세그먼트가 오르면 부분 세그먼트를 이어 붙여 사이드카로 검증하고, 완성 세그먼트를 받는 피어와 공유. hls.js 인스턴스에 `attach()`와 세그먼트 검증 필요 |

</details>

<details>
<summary><strong>벤치마크</strong> — 설정 및 기본값</summary>

### 벤치마크

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `PEER_COUNT` | `10` | 가상 피어 수 |
| `DURATION_SECONDS` | `60` | 측정 시간(초) |
| `RAMP_UP_SECONDS` | `5` | 피어 기동 분산 시간(초) |
| `CHURN_RATE` | `0.15` | 주기별 피어 이탈 확률 |
| `REPORT_INTERVAL_SECONDS` | `10` | 콘솔 보고 주기(초) |
| `BENCHMARK_OUTPUT` | `benchmark-results.json` | JSON 결과 파일 경로 |
| `BENCHMARK_PROJECT_NAME` | `openstreamgrid-benchmark` | 격리된 Compose 프로젝트 이름 |
| `TRACKER_URL` | `http://127.0.0.1:7070` | 호스트 상태 확인용 Tracker URL |
| `ORIGIN_URL` | `http://127.0.0.1:8080` | 호스트 상태 확인용 Origin URL |

</details>

## 성능

### Tracker 처리 용량

클라이언트가 인벤토리 배치와 이웃 뷰를 협상하면(SDK와 Node 피어는 협상합니다)
Tracker 하나가 **방송 하나에서 활성 피어 4000명**을 CPU 코어의 약 40%로
처리하며, REST p95 지연은 약 40 ms, 시그널링은 약 9 MB/s입니다. 이 기능 이전의
클라이언트는 약 1000명에서 코어 하나를 다 씁니다. Apple M5에서 제어 평면
벤치마크(`npm run benchmark:tracker-capacity`)로 측정했으며, 방법과 모든 측정
결과는 [Tracker capacity](docs/tracker-capacity.md)에 있습니다.

<details>
<summary><strong>스케줄러 실험 결과</strong> — 재현 가능한 정책 비교</summary>

<!-- BENCHMARK_SCHEDULER:START -->
### Phase 3 스케줄러 정책 실험: `mixed-workload`

| 정책 | 데드라인 충족 | Peer 승리 | Origin 승리 | 헤지 시작 | 완료 p50 | 완료 p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Node-legacy | 85% | 77.5% | 22.5% | 0% | 860.54 ms | 1,365.97 ms |
| Node-deadline-aware | 100% | 63.75% | 36.25% | 6.75% | 769.12 ms | 1,332.58 ms |
| Browser-legacy | 84.5% | 98.75% | 1.25% | 0% | 801.72 ms | 1,271.02 ms |
| Browser-deadline-aware | 100% | 81.5% | 18.5% | 0.75% | 722.18 ms | 1,265.83 ms |

_고정 시드 `phase3-mixed-2026`, 정책별 결정론적 요청 400건. 프로덕션 스케줄러를 사용하는 통제된 시뮬레이션이며 프로덕션 수용량 주장이 아닙니다. [스케줄러 실험실](benchmarks/scheduler-lab/README.md)을 참고하세요._
<!-- BENCHMARK_SCHEDULER:END -->

<!-- BENCHMARK:START -->
_Benchmark data is generated by running `bash scripts/benchmark.sh --scenario benchmarks/scenarios/ci-smoke.json`. See [benchmark methodology](docs/benchmark-methodology.md) for details._
<!-- BENCHMARK:END -->

</details>

## 개발 및 검증

로컬 개발에는 Node.js 22 이상, npm, Docker Compose v2, FFmpeg가 필요합니다.

```bash
npm ci
npm ci --prefix sdk
npm run build
npm run typecheck
npm test
npm run lint
```

P2P 교환과 Origin 폴백 통합 테스트는 `bash test/docker-test.sh`, 기본 부하
벤치마크는 `bash scripts/benchmark.sh`로 실행할 수 있습니다.

## 문서 링크

| 목적 | 문서 |
| :--- | :--- |
| 연동하기 | [브라우저 SDK](sdk/README.md) · [API 레퍼런스](API_REFERENCE.md) · [예제](sdk/examples/basic.html) |
| 배포하기 | [릴리스 노트](RELEASE_NOTES.md) · [Kubernetes](deploy/k8s/README.md) · [Helm 설정](helm/openstreamgrid/values.yaml) |
| 성능 살펴보기 | [벤치마크 방법](docs/benchmark-methodology.md) · [Tracker 처리 용량](docs/tracker-capacity.md) · [스케줄러 실험실](benchmarks/scheduler-lab/README.md) |
| 설계 이해하기 | [로드맵](docs/ROADMAP.md) · [스케줄러 구조](docs/scheduler-architecture.md) · [변경 이력](CHANGELOG.md) |
| 참여하기 | [기여 가이드](CONTRIBUTING.md) · [행동 강령](CODE_OF_CONDUCT.md) · [보안 정책](SECURITY.md) |

## 함께 만들기

버그 제보, 연동 경험, 아이디어와 Pull Request를 환영합니다.

| 참여 방법 | 시작할 곳 |
| :--- | :--- |
| 질문과 아이디어 | [GitHub Discussions](https://github.com/mytrashcan/OpenStreamGrid/discussions) |
| 버그 제보 | [GitHub Issues](https://github.com/mytrashcan/OpenStreamGrid/issues) |
| 코드 기여 | [개발 환경과 기여 안내](CONTRIBUTING.md) |
| 보안 취약점 제보 | [비공개 제보 절차](SECURITY.md) |

---

<div align="center">

[MIT License](LICENSE) · [English](README.md) · [GitHub](https://github.com/mytrashcan/OpenStreamGrid)

<sub>기존 라이브 스트리밍 환경을 위한 피어 기반 전송.</sub>

</div>
