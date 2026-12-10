# llm-d + Envoy 기반 GPU Prefill/Decode 분리(P/D Disaggregation) 아키텍처 가이드

이 문서는 **llm-d + Envoy + GPU Prefill + GPU Decode**로 추론을 분리하는 아키텍처를 처음 접하는 사람도 이해할 수 있도록 한국어로 설명합니다. 다루는 내용은 다음과 같습니다.

- 왜 Prefill과 Decode를 나누는가
- 각 구성 요소가 무슨 일을 하는가
- 요청 하나가 어떤 경로로 처리되는가
- 각종 기술 약어의 뜻 ([§11 용어집](#11-용어집-기술-약어))

> **범위:** Prefill과 Decode를 **모두 GPU**에서 실행하는 구성(이 저장소의 `configs/gpu-decode/`, `manifests/*/vllm-disagg-pools-gpu-decode.yaml`)만 다룹니다. EKS 클러스터 프로비저닝은 다루지 않습니다([`iac/`](iac/) 참고).
>
> **기준 버전 (2026-12 검증):** llm-d Router `v1.1.0`, vLLM `v0.35.0`, NIXL `v1.5.2`, Envoy Gateway `v1.10.1` + Envoy AI Gateway `v1.3.0`, Gateway API Inference Extension(GAIE) `v1.6.2`.
> 설명은 이 버전들의 소스 코드와 공식 문서를 기준으로 했지만, **실제 하드웨어에서 끝까지 돌려 본 결과는 아닙니다.**

---

## 목차

1. [왜 Prefill/Decode를 분리하는가](#1-왜-prefilldecode를-분리하는가)
2. [전체 아키텍처 한눈에 보기](#2-전체-아키텍처-한눈에-보기)
3. [구성 요소 상세](#3-구성-요소-상세)
4. [요청 하나의 생애 (단계별 흐름)](#4-요청-하나의-생애-단계별-흐름)
5. [KV 캐시 인지 라우팅 상세](#5-kv-캐시-인지-라우팅-상세)
6. [KV 캐시 전송: NIXL과 전송 백엔드](#6-kv-캐시-전송-nixl과-전송-백엔드)
7. [KV 캐시 계층: GPU HBM + 호스트 DRAM 오프로드](#7-kv-캐시-계층-gpu-hbm--호스트-dram-오프로드)
8. [포트 · 라벨 · 헤더 레퍼런스](#8-포트--라벨--헤더-레퍼런스)
9. [이 저장소의 파일 매핑](#9-이-저장소의-파일-매핑)
10. [운영 시 주의사항](#10-운영-시-주의사항)
11. [용어집 (기술 약어)](#11-용어집-기술-약어)

---

## 1. 왜 Prefill/Decode를 분리하는가

### 1.1 LLM 추론은 성격이 다른 두 단계로 이루어진다

| 단계 | 하는 일 | 병목 | 사용자 체감 지표 |
| :--- | :--- | :--- | :--- |
| **Prefill** | 입력 프롬프트 전체(수천~수십만 토큰)를 **한 번에 병렬로** 계산하고, 각 토큰의 Key/Value 텐서(**KV 캐시**)를 만듦 | **연산량 (compute-bound)**: 큰 행렬곱(GEMM) | **TTFT** (첫 토큰까지 걸리는 시간) |
| **Decode** | 토큰을 **하나씩 순서대로** 생성. 토큰마다 모델 가중치와 지금까지의 KV 캐시를 HBM에서 읽음 | **메모리 대역폭 (memory-bound)** | **TPOT** (출력 토큰 하나당 시간) |

### 1.2 한 GPU에서 두 단계를 같이 돌리면 생기는 문제

- **서로 간섭합니다.** 긴 프롬프트의 prefill이 끼어들면, 같은 GPU에서 토큰을 생성 중이던 다른 요청들의 decode가 그동안 멈춥니다. TPOT이 튀고 꼬리 지연(p99)이 나빠집니다.
- **최적 설정이 다릅니다.** prefill은 큰 배치의 대규모 연산에 맞춘 설정이 좋고, decode는 많은 동시 요청을 낮은 지연으로 처리하는 설정이 좋습니다. 한 인스턴스로는 둘 다 최적으로 만들 수 없습니다.
- **증설 단위가 묶입니다.** 입력이 긴 워크로드(RAG)는 prefill 용량이, 출력이 긴 워크로드는 decode 용량이 더 필요합니다. 둘이 한 인스턴스에 묶여 있으면 따로 늘릴 수 없습니다.

### 1.3 해결: P/D 분리 (Disaggregation)

GPU를 **Prefill 전용 풀**과 **Decode 전용 풀**로 나누고, prefill이 만든 KV 캐시를 **RDMA로 decode GPU에 직접** 넘깁니다.

- prefill GPU는 프롬프트 계산만 해서 **TTFT**를 줄입니다.
- decode GPU는 끼어드는 prefill 없이 토큰 생성만 해서 **TPOT이 안정**됩니다.
- 두 풀의 GPU 수를 워크로드 비율에 맞춰 **따로 조정**할 수 있습니다. 이 저장소 기준으로는 `p5.48xlarge` 1대(H100 8장)를 prefill 4 + decode 4로 나눕니다.
- 각 GPU 서버의 **호스트 DRAM**을 KV 캐시 보조 계층으로 써서, HBM에서 밀려난 긴 prefix도 다시 쓸 수 있게 합니다([§7](#7-kv-캐시-계층-gpu-hbm--호스트-dram-오프로드)).

> 분리에는 비용도 있습니다. KV 캐시를 네트워크로 옮겨야 합니다. 그래서 **프롬프트가 짧거나 decode GPU에 이미 캐시가 있으면 분리하지 않고 decode GPU에서 바로 처리**하는 것이 유리합니다. llm-d가 요청마다 이 판단을 합니다([§3.3.5](#335-pd-분리-여부-결정-decider)).

---

## 2. 전체 아키텍처 한눈에 보기

```text
                 ┌──────────────────────────────┐
  Client ──────▶ │  NLB / MetalLB (L4, 외부 노출) │
  (OpenAI API)   └──────────────┬───────────────┘
                                ▼
          ┌─────────────────────────────────────────────┐   gRPC ext_proc    ┌──────────────────────────────┐
          │ Envoy Proxy (Envoy Gateway + AI Gateway)     │ ◀────────────────▶ │ llm-d EPP (Endpoint Picker)  │
          │  Gateway / HTTPRoute → InferencePool         │  (요청 본문 스트리밍) │  + vLLM render (토크나이저)   │
          └───────────────┬─────────────────────────────┘                    │  KV 블록 인덱스 (ZMQ 구독) ◀──┼─┐
                          │ ① EPP가 고른 Decode Pod IP:8000으로 전달          └──────────────────────────────┘ │
                          │   + 헤더 x-llm-d-prefiller-host-port                                         KV 이벤트
                          ▼                                                                           (tcp :5557)
     ┌──────────── Decode Pod (GPU) ──────────────┐                ┌──────── Prefill Pod (GPU) ────────┐ │
     │ llm-d disagg sidecar :8000                 │ ② prefill 요청 │ vLLM :8000                         │ │
     │   └─▶ vLLM (decode) :8200                  │ ─────────────▶ │  MultiConnector                    │─┤
     │        MultiConnector                      │ ◀───────────── │   ├ NixlConnector  (P→D 전송)      │ │
     │         ├ NixlConnector  (P→D 전송)        │  KV 메타데이터   │   └ OffloadingConnector (DRAM)    │ │
     │         └ OffloadingConnector (DRAM 계층)  │                └──────────────┬────────────────────┘ │
     │ ③ NIXL로 KV 블록을 GPU→GPU RDMA pull ◀───────────────────────────────────────┘                      │
     │ ④ 토큰 생성 → SSE 스트리밍으로 응답          │ ───────────────────────────────────────────────────────┘
     └────────────────────────────────────────────┘
```

**핵심 흐름 요약**

1. Envoy가 요청을 받아 **llm-d EPP**에 "어느 pod로 보낼까?"라고 묻습니다(ext_proc).
2. EPP는 **KV 캐시 보유 상태**와 **부하**를 보고 Decode GPU pod를 고릅니다. 필요하면 Prefill GPU pod도 고르고, 그 주소를 헤더에 담습니다.
3. 요청은 **Decode pod의 sidecar**로 갑니다. sidecar는 먼저 **Prefill pod**에 프롬프트 계산을 시킵니다.
4. Decode pod의 vLLM이 Prefill GPU의 KV 캐시를 **NIXL(GPUDirect RDMA)로 직접 읽어 와서** 토큰을 생성하고, 클라이언트에 스트리밍합니다.
5. 모든 vLLM pod는 KV 블록이 생기거나 지워질 때마다 **KV 이벤트**를 발행합니다. EPP는 이를 구독해 "어느 pod에 어떤 프롬프트 조각이 캐시돼 있는지"를 실시간으로 압니다. 대상은 HBM에 있는 블록과 DRAM으로 내려간 블록 모두입니다.

---

## 3. 구성 요소 상세

### 3.1 Kubernetes Gateway API와 GAIE: 라우팅을 선언하는 표준 API

| 리소스 | 역할 | 이 저장소 |
| :--- | :--- | :--- |
| `GatewayClass` | 어떤 게이트웨이 구현체(컨트롤러)를 쓸지 지정 (`eg` = Envoy Gateway) | `manifests/common/gateway.yaml` |
| `Gateway` | 실제 진입점(리스너 포트 80). `EnvoyProxy`로 외부 LB 노출 방식을 지정 | 같은 파일 |
| `HTTPRoute` | `/v1/chat/completions`, `/v1/completions` 경로를 어디로 보낼지. 대상이 일반 Service가 아니라 **`InferencePool`** | 같은 파일 |
| **`InferencePool`** (GAIE) | "추론 서버 pod들의 묶음 + 그 묶음에서 pod를 고를 **EPP**"를 정의. `selector: app=vllm-worker`, `targetPorts: 8000`, `endpointPickerRef: hetero-vllm-pool-epp:9002` | Helm 차트가 생성 (`values-pd.yaml`) |

**GAIE**(Gateway API Inference Extension)는 Gateway API를 LLM 추론용으로 확장한 쿠버네티스 공식 프로젝트입니다. 핵심은 "로드밸런서가 pod를 직접 고르지 않고, **외부 Endpoint Picker(EPP)에게 물어본다**"는 프로토콜입니다. v1.0부터 GAIE 저장소에는 `InferencePool` API와 EPP 프로토콜만 남았고, EPP 구현은 llm-d Router로 옮겨졌습니다.

### 3.2 Envoy Gateway + Envoy AI Gateway: 데이터 플레인

![](https://github.com/gnosia93/xpu-disagg-infer/blob/main/images/gateway%20api-envoy-gw-arch.jpg)

- **Envoy Proxy**는 실제 트래픽을 처리하는 고성능 L7 프록시입니다. TLS, HTTP/2, 긴 SSE 스트리밍을 처리합니다.
- **Envoy Gateway**는 Gateway API 리소스를 읽어 Envoy 설정으로 바꿔 주는 컨트롤 플레인입니다(xDS로 설정 전달).
- **Envoy AI Gateway**는 Envoy Gateway의 확장 서버입니다. Envoy Gateway 혼자서는 `InferencePool` 백엔드를 처리하지 못하고 **확장 서버를 통해서만** 처리합니다. 그 확장 서버가 AI Gateway입니다. 그래서 이 저장소는 Envoy Gateway를 AI Gateway 설정과 InferencePool addon 값으로 설치합니다.
- **ext_proc**(External Processing)는 Envoy가 요청 처리 중에 외부 gRPC 서비스(여기서는 EPP)를 호출해 헤더와 본문을 넘기고, 처리 지시를 받는 필터입니다. llm-d EPP는 **`FULL_DUPLEX_STREAMED`** 본문 모드만 지원하며, AI Gateway가 이를 기본으로 설정합니다.
- EPP가 고른 목적지 pod는 Envoy의 동적 메타데이터(`envoy.lb` 네임스페이스의 `x-gateway-destination-endpoint`)로 전달됩니다. Envoy는 쿠버네티스 Service 로드밸런싱을 거치지 않고 **그 pod IP로 직접** 보냅니다.

### 3.3 llm-d Router / EPP: 라우팅의 두뇌

**llm-d**는 쿠버네티스 네이티브 분산 LLM 추론 프로젝트입니다. 그중 **llm-d Router**(예전 이름 Inference Scheduler)가 GAIE의 EPP를 구현합니다. EPP는 **플러그인 파이프라인**으로 동작하며, 설정은 `manifests/common/values-pd.yaml`의 `EndpointPickerConfig`(`apiVersion: llm-d.ai/v1`)에 있습니다.

```text
요청 도착
  │
  ├─[데이터 계층] metrics-data-source + core-metrics-extractor   → 각 pod의 큐 길이, KV 사용률 (vLLM /metrics)
  │               endpoint-notification-source                  → pod 추가/삭제 감지 → KV 이벤트 구독 시작/종료
  │
  ├─[토큰화]      token-producer  ──▶ vLLM render 사이드카 (localhost:8000, 실제 모델 토크나이저·채팅 템플릿)
  │
  ├─[캐시 조회]   precise-prefix-cache-producer  → 토큰을 KV 블록 해시로 바꿔 "pod별로 몇 블록 캐시돼 있나" 계산
  │
  ├─[스케줄링]    disagg-profile-handler (decode-first)
  │                 1) decode 프로파일: decode-filter → prefix-cache-scorer(×3) + kv-cache-utilization-scorer(×2) → max-score-picker
  │                 2) prefix-based-pd-decider: 고른 decode pod 기준 "캐시 안 된 토큰 수 ≥ 256" 인가?
  │                 3) 그렇다면 prefill 프로파일: prefill-filter → prefix-cache-scorer(×3) + queue-scorer(×1) → max-score-picker
  │
  └─ 결과: 목적지 = decode pod,  헤더 x-llm-d-prefiller-host-port = prefill pod (분리할 때만)
```

#### 3.3.1 데이터 계층
- **metrics-data-source / core-metrics-extractor**: 각 vLLM pod의 Prometheus 메트릭(`/metrics`)을 주기적으로 수집합니다. 대기 중인 요청 수, KV 캐시 사용률 등입니다.
- **endpoint-notification-source**: InferencePool에 pod가 추가되거나 빠지는 것을 감지해 다른 플러그인에 알립니다. 정밀 캐시 인덱스가 pod별 ZMQ 구독을 열고 닫을 때 씁니다.

#### 3.3.2 토큰화 (`token-producer` + vLLM render 사이드카)
EPP pod 안에 **vLLM 이미지를 `vllm launch render` 모드로 띄운 사이드카**가 있습니다. 서빙 모델과 **똑같은 토크나이저와 채팅 템플릿**으로 프롬프트를 토큰 ID로 바꿉니다. 바이트 길이로 대충 추정하는 방식과 달리, vLLM 엔진이 실제로 캐시하는 블록과 정확히 같은 토큰 단위로 비교할 수 있습니다. 그래서 "정밀(precise)" prefix 캐시라고 부릅니다.

#### 3.3.3 정밀 prefix 캐시 인덱스 (`precise-prefix-cache-producer`)
- vLLM은 KV 블록을 저장하거나 지울 때마다 `BlockStored`/`BlockRemoved` **KV 이벤트**를 ZMQ로 발행합니다.
- EPP는 InferencePool의 pod들을 찾아 **각 pod의 `:5557` 포트에 직접 접속(구독)**합니다. 그래서 이벤트를 보낸 pod가 누구인지 확실히 압니다. 토픽은 `kv@<모델명>`입니다.
- 요청이 오면 토큰을 블록 단위(설정값 16토큰)로 해시하고, 인덱스에서 **pod별로 앞에서부터 연속해서 캐시된 블록 수**를 구합니다.
- 블록 해시는 EPP가 토큰에서 직접 다시 계산합니다. 그래서 EPP의 `blockSizeTokens`가 vLLM의 `block-size`와 같을 필요는 없습니다.
- `speculativeIndexing`: 방금 어떤 pod로 보낸 요청의 블록을, 실제 KV 이벤트가 도착하기 전 잠깐(기본 2초) "그 pod에 있을 것"으로 가정해 둡니다. 같은 prefix의 연속 요청이 같은 pod로 몰리게 하는 기능입니다.
- **저장 계층 가중치**: 이벤트에는 블록이 저장된 매체(medium)가 들어 있습니다. **GPU HBM 블록(`gpu`)은 1.0**, **호스트 DRAM으로 오프로드된 블록(`cpu`)은 0.8**이 기본 가중치입니다. DRAM에만 prefix가 남아 있어도 그 pod가 선택될 가능성이 높아집니다.

#### 3.3.4 필터 · 스코어러 · 피커
- **필터**: `prefill-filter` / `decode-filter`는 pod 라벨 **`llm-d.ai/role`**(`prefill` / `decode`)로 후보를 거릅니다.
- **스코어러**: 후보 pod마다 0~1 점수를 매기고 가중치를 곱해 합산합니다.
  - `prefix-cache-scorer`: 캐시 적중 비율
  - `kv-cache-utilization-scorer`: KV 메모리 여유
  - `queue-scorer`: 대기열이 짧을수록 높은 점수
- **피커**: `max-score-picker`가 합산 점수가 가장 높은 pod를 고릅니다.

#### 3.3.5 P/D 분리 여부 결정 (decider)
`disagg-profile-handler`는 **decode-first** 방식으로 동작합니다.
1. 먼저 **decode pod를 고릅니다.** 캐시가 많고 여유 있는 pod가 선택됩니다.
2. `prefix-based-pd-decider`가 **그 decode pod에 캐시돼 있지 않은 토큰 수**를 셉니다.
3. 그 수가 **`nonCachedTokens`(이 저장소 기본값 256) 이상**이면 원격 prefill을 하기로 하고 prefill pod를 추가로 고릅니다. 미만이면 decode GPU가 **전체를 혼자 처리**합니다. 짧은 프롬프트나 이미 캐시된 대화가 여기에 해당합니다.

> GPU decode에서는 decode GPU가 짧은 prefill을 직접 해도 빠릅니다. 그래서 전송 비용과 decode 간섭을 비교해 `nonCachedTokens`를 더 크게(예: 512~2048) 잡는 것도 고려할 만합니다. 실측으로 정하세요.

#### 3.3.6 EPP 이중화
KV 블록 인덱스는 **EPP 메모리 안에** 있습니다. 그래서 이 저장소는 EPP를 1개로 운영합니다. 차트에서 replica를 늘리면 기본적으로 **Active-Passive**(리더 선출) 방식이 되어, 한 개만 실제로 라우팅합니다.

### 3.4 llm-d disagg sidecar: Decode pod 안의 P/D 조율자

Decode pod에는 컨테이너가 2개 있습니다.

| 컨테이너 | 포트 | 역할 |
| :--- | :--- | :--- |
| `disagg-sidecar` (`ghcr.io/llm-d/llm-d-router-disagg-sidecar:v1.1.0`) | **8000** (InferencePool 대상 포트) | 요청을 받아 prefill/decode 순서를 조율 |
| `vllm-decode` (`vllm/vllm-openai:v0.35.0`, GPU 1장) | **8200** (pod 내부 전용) | 실제 토큰 생성 |

sidecar의 동작은 소스 코드(`connector_nixlv2.go`)로 확인했습니다.
1. 헤더 `x-llm-d-prefiller-host-port`가 **없으면**, 요청을 그대로 로컬 vLLM(8200)에 넘깁니다. 분리하지 않는 경우입니다.
2. 헤더가 **있으면**, 클라이언트 요청을 복사해 **prefill 요청**을 만듭니다.
   - `max_tokens`(와 `max_completion_tokens`)를 **1**로 바꾸고 `stream=false`로 설정합니다. 프롬프트 계산만 시키려는 것입니다.
   - `kv_transfer_params`에 `do_remote_decode: true`를 넣습니다. 이 KV를 다른 곳에서 decode할 것이니 보관하라는 뜻입니다.
3. Prefill pod가 응답에 **KV 메타데이터**(어느 엔진의 어느 블록인지, `remote_engine_id`·`remote_block_ids`·`remote_host`·`remote_port`)를 담아 돌려줍니다.
4. sidecar는 원래 요청에 그 메타데이터를 `kv_transfer_params`로 붙여 로컬 vLLM(8200)에 보냅니다. decode vLLM은 NIXL로 해당 블록을 **당겨 온(pull)** 뒤 생성을 이어 갑니다.
5. 생성된 토큰은 sidecar를 거쳐 Envoy로, 다시 클라이언트로 스트리밍됩니다.

주요 플래그(v1.1.0): `--port=8000 --model-server-port=8200 --kv-connector=nixlv2 --secure-serving=false`. `nixlv2`는 NixlConnector를 포함한 MultiConnector에도 그대로 씁니다. 기본값이 TLS라서, 평문 HTTP 경로에서는 `--secure-serving=false`가 필요합니다. 신뢰할 수 없는 클라이언트가 접근할 수 있는 환경에서는 `--enable-ssrf-protection=true`와 NetworkPolicy를 권장합니다.

### 3.5 vLLM: 추론 엔진

설정 파일은 `configs/gpu-decode/vllm-prefill.yaml`, `vllm-decode.yaml`입니다.

| 설정 | Prefill | Decode | 의미 |
| :--- | :--- | :--- | :--- |
| 이미지 | `vllm/vllm-openai:v0.35.0` | 동일 | 기본 GPU 이미지에 NIXL·UCX·LIBFABRIC·EFA가 포함되어 있음 |
| 모델 / TP | `Qwen/Qwen3-30B-A3B-Instruct-2507`, TP=1 | 동일 | P와 D는 **같은 모델, 같은 TP** |
| `kv-transfer-config` | `MultiConnector` = `NixlConnector`(`kv_both`, `cuda`) + `OffloadingConnector` | 동일 | upstream 통합 테스트와 같은 구성. 방향은 요청마다 sidecar가 정함 |
| `block-size` | 16 | 16 | GPU 기본값, P와 D가 같아야 함 |
| `enable-prefix-caching` | on | on | 같은 prefix의 KV 재사용, KV 이벤트의 전제 조건 |
| `enable-chunked-prefill` | on | — | 긴 프롬프트를 나눠서 처리 |
| `kv-events-config` | `tcp://*:5557`, 토픽 `kv@<model>` | 동일 | EPP가 구독하는 이벤트 발행 |
| `cpu_bytes_to_use` (Offloading) | 160 GiB | 160 GiB | pod별 호스트 DRAM 오프로드 계층 크기 |

- **KV 캐시**: Transformer의 각 층이 과거 토큰에 대해 계산해 둔 Key/Value 텐서입니다. 이것이 있으면 과거 토큰을 다시 계산하지 않아도 됩니다. vLLM은 이를 block-size 토큰 단위의 **블록**으로 관리합니다(PagedAttention).
- Prefill과 Decode가 **같은 vLLM 버전과 같은 GPU 어텐션 백엔드**를 쓰므로 NIXL 핸드셰이크 호환성 검사(`enforce_handshake_compat`)를 기본값(true)으로 둡니다.
- 더 큰 dense 모델(예: 70B)은 양쪽 모두 `tensor-parallel-size: 4`로 올립니다([docs/gpu-decode-guide.md](docs/gpu-decode-guide.md) §5).

---

## 4. 요청 하나의 생애 (단계별 흐름)

### 4.1 분리되는 경우 (긴 프롬프트, 캐시 미스)

```text
Client      Envoy           EPP                     Decode Pod (sidecar → vLLM, GPU)   Prefill Pod (GPU vLLM)
  │ POST /v1/chat/completions (stream=true)
  │──────────▶│
  │           │ ext_proc: 헤더+본문 ─────▶│
  │           │                          │ 1. render 사이드카로 토큰화
  │           │                          │ 2. pod별 캐시 블록 수 조회 (정밀 인덱스, HBM+DRAM)
  │           │                          │ 3. decode pod 선택 → 미캐시 토큰 ≥ 256 → prefill pod 선택
  │           │◀─ 목적지=decode pod, 헤더 x-llm-d-prefiller-host-port=prefill:8000
  │           │── 요청 전달 ─────────────────────────────▶│ sidecar :8000
  │           │                                          │── prefill 요청 (max_tokens=1, stream=false,
  │           │                                          │    kv_transfer_params.do_remote_decode=true) ──▶│
  │           │                                          │                                                │ 프롬프트 전체 계산(GEMM)
  │           │                                          │◀── 응답 + KV 메타데이터 (engine/block IDs) ─────│ KV는 HBM에 보관
  │           │                                          │── decode 요청 (kv_transfer_params) → vLLM :8200
  │           │                                          │   vLLM: NIXL 핸드셰이크(TCP 5600) 후
  │           │                                          │◀═══ GPUDirect RDMA로 KV 블록 pull (GPU→GPU) ═════│ (전송 후 블록 해제)
  │           │                                          │   토큰 생성 (decode 배치에 합류)
  │◀══════════│◀════════════ SSE 토큰 스트림 ═════════════│
  │           │                          │◀── KV 이벤트 (BlockStored …) ── 양쪽 pod :5557 (EPP가 구독)
```

### 4.2 분리하지 않는 경우 (짧은 프롬프트, 또는 decode pod에 이미 캐시)
- EPP가 고른 decode pod에서 캐시되지 않은 토큰이 256개 미만이면, 헤더 없이 **decode GPU 하나가 prefill과 decode를 모두 처리**합니다.
- 예를 들어 멀티턴 대화의 다음 턴이 그렇습니다. 이전 대화의 KV가 그 decode pod의 HBM에 남아 있거나 DRAM에 오프로드돼 있으면, 새로 들어온 몇십 토큰만 계산하면 됩니다. 네트워크 전송 비용이 들지 않습니다.

### 4.3 두 경우를 가르는 것
| 상황 | EPP 결정 | 이유 |
| :--- | :--- | :--- |
| 32K 토큰 RAG 문서, 처음 보는 프롬프트 | 분리 (prefill GPU) | 긴 prefill을 decode GPU에서 하면 진행 중인 다른 요청들의 토큰 생성이 멈춤 |
| 같은 문서로 두 번째 질문 | decode pod 로컬 처리 | prefix가 decode pod(HBM 또는 DRAM)에 캐시됨 |
| "안녕?" 같은 짧은 질문 | decode pod 로컬 처리 | 전송 오버헤드가 계산보다 큼 |

---

## 5. KV 캐시 인지 라우팅 상세

**왜 중요한가?** 같은 시스템 프롬프트, 같은 RAG 문서, 같은 대화 기록을 가진 요청이 **그 KV를 가진 pod로 가면** prefill을 거의 건너뜁니다. 일반 로드밸런서(라운드로빈·최소 연결)는 이를 모르기 때문에 매번 처음부터 다시 계산합니다.

| 방식 | 캐시 상태를 아는 방법 | 정확도 | 이 저장소 |
| :--- | :--- | :--- | :--- |
| 근사(approx) prefix | EPP가 자기가 보낸 요청 기록으로 추정 | 엔진의 실제 eviction을 모름 | 사용 안 함 |
| **정밀(precise) prefix** | vLLM이 보내는 **실제 KV 이벤트**로 인덱스 유지 + 실제 토크나이저로 토큰화 | 높음 | **사용** |

**블록 매칭 예시** (블록 16토큰):

```text
요청 토큰:   [시스템 프롬프트 64토큰][RAG 문서 4,000토큰][질문 30토큰]
             └ 블록 0..3 ┘└──── 블록 4..253 ────┘└ 블록 254..255
decode pod A: 블록 0..253 보유 (HBM/DRAM) → 미캐시 ≈ 30토큰  → 256 미만 → A에서 로컬 처리
decode pod B: 블록 0..3   보유             → 미캐시 ≈ 4,030토큰 → (B가 골라졌다면) prefill GPU로 분리
```
스코어러 가중치 때문에 보통 A가 선택됩니다. prefix 캐시 가중치 3에 KV 여유 가중치 2입니다.

---

## 6. KV 캐시 전송: NIXL과 전송 백엔드

**NIXL**(NVIDIA Inference Xfer Library)은 분산 추론에서 KV 캐시 같은 큰 텐서를 노드 사이로 옮기는 오픈소스 전송 라이브러리입니다(`github.com/ai-dynamo/nixl`). vLLM의 `NixlConnector`가 이를 사용합니다.

- **동작:** 양쪽 vLLM이 먼저 **side channel(TCP 5600)**로 메타데이터를 교환합니다(핸드셰이크). 그다음 decode 쪽이 prefill GPU 메모리에서 KV 블록을 **RDMA READ로 직접 읽어 옵니다(pull)**.
- **GPUDirect RDMA:** NIC가 GPU 메모리(HBM)에 직접 접근하므로 호스트 메모리를 거치지 않고 GPU→GPU로 전송합니다.
- **전송 백엔드(플러그인)를 바꿔 끼울 수 있습니다.**

| 백엔드 | 네트워크 | 이 저장소 |
| :--- | :--- | :--- |
| **UCX** | InfiniBand, RoCEv2 (verbs), 같은 노드 안은 CUDA IPC | 온프렘 (`configs/gpu-decode/` 기본값) |
| **LIBFABRIC** | AWS **EFA** (libfabric `efa` provider, SRD 프로토콜) | AWS EKS (매니페스트에서 `--kv-transfer-config`를 덮어씀) |

- 양쪽이 **같은 백엔드**를 써야 합니다.
- AWS EFA에서는 **hugepages**(2 MiB)가 필요하므로 pod가 `hugepages-2Mi`를 요청합니다. EFA 트래픽은 **같은 서브넷 안에서만** 동작하고, 보안그룹에 자기 자신을 대상으로 한 전체 허용 규칙이 있어야 합니다.
- 자세한 내용은 [docs/nixl-libfabric-efa-guide.md](docs/nixl-libfabric-efa-guide.md)를 참고하세요.

---

## 7. KV 캐시 계층: GPU HBM + 호스트 DRAM 오프로드

GPU HBM은 빠르지만 작습니다(H100 80 GB). 긴 컨텍스트와 많은 세션의 KV를 HBM에만 두면 금방 밀려나서, 같은 prefix가 다시 와도 처음부터 계산해야 합니다. 이 구성은 각 GPU 서버의 **호스트 DRAM**을 2단계 계층으로 씁니다.

```text
 ┌──────────── GPU 서버 (prefill 또는 decode pod) ────────────┐
 │  GPU HBM (활성 KV, 빠름)                                   │
 │     ▲▼  OffloadingConnector: 완료된 블록을 비동기 DMA로 복사 │
 │  호스트 DRAM (오프로드 KV, pod당 160 GiB, pinned memory)    │
 │     → 캐시 히트 시 HBM으로 다시 올림 (promote)              │
 └─────────────────────────────────────────────────────────────┘
```

- **`OffloadingConnector`**는 vLLM에 내장된 KV 오프로드 커넥터입니다(CUDA/ROCm/XPU 지원). 완료된 KV 블록을 **pinned 호스트 메모리**에 비동기 DMA(`cudaMemcpyAsync`)로 복사해 두고, 다시 필요할 때 GPU로 올립니다. 모델 연산과 겹쳐 실행되므로 추가 부담이 작습니다.
- `MultiConnector`로 **NixlConnector(P→D 전송)**와 함께 씁니다. prefill pod와 decode pod 모두 같은 구성이어야 합니다. vLLM upstream에 이 조합의 통합 테스트(`run_multi_connector_accuracy_test.sh`)가 있습니다.
- **`self_describing_kv_events: true`**를 켜면 DRAM으로 내려간 블록도 KV 이벤트로 발행되어, EPP가 `cpu` 계층(가중치 0.8)으로 점수를 매깁니다.
- **용량 계산 예시:** `p5.48xlarge`의 호스트 RAM은 2 TiB이고 pod는 8개입니다. pod당 오프로드 160 GiB + 런타임 여유로 메모리 요청을 200Gi로 잡았습니다(8 × 200Gi = 1.6 TiB).

---

## 8. 포트 · 라벨 · 헤더 레퍼런스

### 포트
| 포트 | 위치 | 용도 |
| :--- | :--- | :--- |
| 80 | Gateway 리스너 | 클라이언트 진입 (HTTP) |
| 9002 | EPP | ext_proc gRPC (Envoy ↔ EPP) |
| 9003 | EPP | gRPC health check |
| 9090 | EPP | Prometheus 메트릭 |
| 8000 | EPP pod 내부 | vLLM render 사이드카 (토크나이저) |
| **8000** | Prefill pod / Decode pod | InferencePool 대상 포트 (prefill: vLLM, decode: sidecar) |
| 8200 | Decode pod 내부 | decode vLLM (sidecar 뒤) |
| 5557 | 모든 vLLM pod | KV 이벤트 ZMQ PUB (EPP가 구독) |
| 5558 | 모든 vLLM pod | KV 이벤트 replay (누락 이벤트 재전송) |
| 5600 | 모든 vLLM pod | NIXL side channel (핸드셰이크·메타데이터) |

### 라벨
| 라벨 | 값 | 용도 |
| :--- | :--- | :--- |
| `app` | `vllm-worker` | InferencePool selector (prefill + decode 모두) |
| `llm-d.ai/role` | `prefill` / `decode` | EPP `prefill-filter` / `decode-filter` |

### 헤더 / 요청 필드
| 이름 | 누가 설정 | 의미 |
| :--- | :--- | :--- |
| `x-gateway-destination-endpoint` (Envoy 동적 메타데이터 `envoy.lb`) | EPP → Envoy | 요청을 보낼 pod 주소 |
| `x-llm-d-prefiller-host-port` | EPP → sidecar | 원격 prefill할 pod 주소 (분리할 때만). 예전 이름 `x-prefiller-host-port`도 함께 전송 |
| `kv_transfer_params` (요청 본문) | sidecar ↔ vLLM | `do_remote_decode` / `do_remote_prefill`, `remote_engine_id`, `remote_block_ids` 등 KV 전송 메타데이터 |

---

## 9. 이 저장소의 파일 매핑

| 파일 | 내용 |
| :--- | :--- |
| `manifests/common/values-pd.yaml` | llm-d Router Helm 값: EPP, render 사이드카, **P/D 플러그인 설정**, InferencePool |
| `manifests/common/llmd-routing.yaml` | 위 Helm 값을 `helm template`으로 렌더링한 결과 (Helm 없이 설치할 때) |
| `manifests/common/gateway.yaml` | GatewayClass, Gateway, HTTPRoute |
| `configs/gpu-decode/vllm-prefill.yaml`, `vllm-decode.yaml` | vLLM 엔진 설정 (ConfigMap으로 마운트) |
| `manifests/aws-eks/vllm-disagg-pools-gpu-decode.yaml` | AWS: GPU prefill + GPU decode (+ sidecar), EFA/LIBFABRIC, NLB용 EnvoyProxy |
| `manifests/on-prem-ocp/vllm-disagg-pools-gpu-decode.yaml` | 온프렘: GPU prefill + GPU decode, RoCE/UCX, MetalLB |
| `docs/gpu-decode-guide.md` | 배포 절차, 용량 계산, 튜닝 (영문) |

---

## 10. 운영 시 주의사항

- **버전과 모델을 일치시키세요.** prefill과 decode의 vLLM 버전과 모델, TP, `block-size`, KV 이벤트 토픽(`kv@<model>`), EPP의 `modelName`(두 군데)이 모두 같아야 합니다.
- **타임아웃:** 긴 컨텍스트 prefill과 긴 스트리밍을 고려해 HTTPRoute 타임아웃을 600초로 잡았습니다. EnvoyProxy의 `drainTimeout`은 300초로, 롤링 업데이트 중 스트림이 끊기지 않게 했습니다.
- **EPP 단일 인스턴스:** KV 인덱스가 메모리에 있으므로 EPP 재시작 직후에는 캐시 정보가 비어 있습니다. KV 이벤트가 다시 쌓이면서 회복됩니다.
- **P:D 비율:** 입력이 긴 워크로드는 prefill pod를, 출력이 긴 워크로드는 decode pod를 늘립니다. TTFT와 TPOT 지표를 보면서 조정하세요.
- **`nonCachedTokens`:** 너무 작으면 짧은 요청까지 전송 비용을 치르고, 너무 크면 decode GPU에서 긴 prefill이 돌아 TPOT이 흔들립니다. 실측으로 정하세요.
- **보안:** sidecar 포트(8000)는 Envoy와 EPP에서만 접근하도록 NetworkPolicy를 거는 것을 권장합니다. 헤더로 prefill 대상을 바꿀 수 있기 때문입니다.
- **설정 검증:** EPP 플러그인 설정을 바꾼 뒤에는 `--validate-config`로 먼저 검사하세요([deployment-guide Step 3](docs/deployment-guide.md)).

---

## 11. 용어집 (기술 약어)

### 추론 · 모델
| 약어/용어 | 풀이 | 설명 |
| :--- | :--- | :--- |
| **LLM** | Large Language Model | 대규모 언어 모델 |
| **P/D** | Prefill / Decode | 추론의 두 단계. P/D 분리 = 두 단계를 다른 GPU(서버)에서 실행 |
| **Prefill** | — | 입력 프롬프트를 한 번에 계산해 KV 캐시를 만드는 단계 (연산 집약) |
| **Decode** | — | 토큰을 하나씩 생성하는 단계 (메모리 대역폭 집약) |
| **KV Cache** | Key-Value Cache | 어텐션의 Key/Value 텐서를 저장해 둔 것. 이전 토큰을 다시 계산하지 않게 해 줌 |
| **Prefix Caching** | — | 같은 앞부분(prefix)을 가진 요청끼리 KV 캐시를 재사용 |
| **PagedAttention** | — | vLLM의 KV 캐시 관리 방식. 고정 크기 블록(페이지) 단위로 관리 |
| **Chunked Prefill** | — | 긴 프롬프트의 prefill을 여러 조각으로 나눠 처리 |
| **TTFT** | Time To First Token | 요청 후 첫 토큰이 나올 때까지의 시간 (prefill 성능) |
| **TPOT** | Time Per Output Token | 출력 토큰 하나당 걸리는 시간 (decode 성능) |
| **p99** | 99th percentile | 하위 99%를 덮는 지연 값 (꼬리 지연) |
| **GEMM** | General Matrix Multiply | 일반 행렬곱. prefill 연산의 대부분 |
| **FLOPS** | Floating-point Operations Per Second | 초당 부동소수점 연산 수 (연산 성능) |
| **MoE** | Mixture of Experts | 여러 전문가 서브네트워크 중 일부만 활성화하는 모델 (예: Qwen3-30B-A3B, 토큰당 약 3B 활성) |
| **Dense 모델** | — | 모든 파라미터를 매 토큰 사용하는 일반 모델 |
| **TP** | Tensor Parallelism | 한 모델의 층을 여러 GPU에 쪼개 병렬 실행 |
| **BF16** | Brain Floating Point 16 | 16비트 부동소수점 형식. 학습·추론에 널리 쓰임 |
| **RAG** | Retrieval-Augmented Generation | 검색한 문서를 프롬프트에 넣어 답변하는 방식 (긴 입력이 많음) |
| **SSE** | Server-Sent Events | 서버가 HTTP로 이벤트를 계속 밀어 주는 방식. 토큰 스트리밍에 사용 |
| **OpenAI API** | — | `/v1/chat/completions` 등 사실상 표준이 된 LLM HTTP API 형식. vLLM이 호환 |
| **vLLM** | — | 고성능 오픈소스 LLM 추론 엔진 |

### llm-d · 게이트웨이
| 약어/용어 | 풀이 | 설명 |
| :--- | :--- | :--- |
| **llm-d** | — | 쿠버네티스 네이티브 분산 LLM 추론 프로젝트 (Router, sidecar 등) |
| **EPP** | Endpoint Picker (Endpoint Picker Proxy) | 요청마다 보낼 pod를 고르는 컴포넌트. llm-d Router의 핵심 |
| **GAIE** (GIE) | Gateway API Inference Extension | Gateway API를 LLM 추론용으로 확장한 쿠버네티스 프로젝트. `InferencePool` API 제공 |
| **InferencePool** | — | 추론 서버 pod 묶음과 그 EPP를 정의하는 쿠버네티스 리소스 |
| **Gateway API** | — | 쿠버네티스의 차세대 트래픽 라우팅 표준 (Ingress의 후속) |
| **Envoy** | — | CNCF의 고성능 L7 프록시 |
| **Envoy Gateway** | — | Gateway API로 Envoy를 관리하는 컨트롤러 |
| **Envoy AI Gateway** | — | Envoy Gateway 확장. InferencePool 백엔드 처리 등 AI 트래픽 기능 |
| **ext_proc** | External Processing | Envoy가 요청 처리 중 외부 gRPC 서버를 호출하는 필터 |
| **xDS** | (x) Discovery Service | Envoy에 설정을 동적으로 내려주는 API 묶음 (LDS, RDS, CDS 등) |
| **gRPC** | gRPC Remote Procedure Call | HTTP/2 기반 고성능 RPC 프레임워크 |
| **L4 / L7** | OSI Layer 4 / 7 | L4 = TCP/UDP 수준, L7 = HTTP 등 애플리케이션 수준 처리 |
| **NLB** | Network Load Balancer | AWS의 L4 로드밸런서 |
| **ALB / LBC** | Application Load Balancer / AWS Load Balancer Controller | AWS L7 LB / 쿠버네티스에서 AWS LB를 만들어 주는 컨트롤러 |
| **MetalLB** | — | 온프렘 쿠버네티스에서 LoadBalancer 타입 서비스를 제공 |
| **ZMQ** (ZeroMQ) | — | 경량 메시징 라이브러리. vLLM KV 이벤트 발행(PUB)/구독(SUB)에 사용 |
| **PUB/SUB** | Publish / Subscribe | 발행자가 토픽으로 메시지를 내보내고 구독자가 받는 방식 |
| **SSRF** | Server-Side Request Forgery | 서버가 공격자가 지정한 주소로 요청하게 만드는 공격 |
| **Helm** | — | 쿠버네티스 패키지(차트) 관리 도구 |
| **CRD** | Custom Resource Definition | 쿠버네티스에 새 리소스 종류를 추가하는 정의 |

### 네트워크 · KV 전송
| 약어/용어 | 풀이 | 설명 |
| :--- | :--- | :--- |
| **NIXL** | NVIDIA Inference Xfer Library | KV 캐시 등 추론 데이터를 노드 사이로 옮기는 전송 라이브러리 |
| **RDMA** | Remote Direct Memory Access | 원격 서버 메모리를 CPU·OS 개입 없이 직접 읽고 쓰는 기술 |
| **GDR** | GPUDirect RDMA | NIC가 GPU 메모리에 직접 RDMA. 호스트 메모리를 거치지 않음 |
| **UCX** | Unified Communication X | RDMA·공유메모리·CUDA IPC 등 여러 전송을 추상화한 통신 프레임워크 |
| **libfabric / OFI** | OpenFabrics Interfaces | 고성능 패브릭 통신 API. AWS EFA는 libfabric `efa` provider로 사용 |
| **EFA** | Elastic Fabric Adapter | AWS의 고성능 네트워크 인터페이스 (OS 우회, RDMA 유사 통신) |
| **SRD** | Scalable Reliable Datagram | EFA가 쓰는 AWS 고유 전송 프로토콜 (멀티패스, 순서 비보장 신뢰 전송) |
| **ENA** | Elastic Network Adapter | AWS 일반 IP 네트워크 인터페이스 |
| **RoCEv2** | RDMA over Converged Ethernet v2 | 이더넷(UDP/IP) 위에서 RDMA |
| **InfiniBand (IB)** | — | HPC용 저지연·고대역 네트워크 |
| **verbs** | (IB verbs) | RDMA 장치를 다루는 저수준 API (`libibverbs`) |
| **CUDA IPC** | CUDA Inter-Process Communication | 같은 노드의 다른 프로세스 GPU 메모리에 직접 접근 |
| **DMA** | Direct Memory Access | CPU 개입 없이 장치가 메모리를 복사 (GPU↔호스트 오프로드에 사용) |
| **Hugepages** | — | 4 KiB 대신 2 MiB/1 GiB 단위 메모리 페이지. EFA가 필요로 함 |
| **Pinned memory** | — | 스왑·이동되지 않게 고정된 호스트 메모리. GPU DMA와 RDMA에 필요 |
| **IPC_LOCK** | (Linux capability) | 메모리를 고정(pin)할 권한. RDMA 등록·pinned 메모리에 필요 |

### 하드웨어 · 메모리
| 약어/용어 | 풀이 | 설명 |
| :--- | :--- | :--- |
| **GPU** | Graphics Processing Unit | 대규모 병렬 연산 장치 (예: NVIDIA H100) |
| **HBM** | High Bandwidth Memory | GPU에 붙은 적층 메모리. 수 TB/s 대역폭, 용량은 작음 (80~192 GB) |
| **DRAM** | Dynamic RAM | 서버 주메모리. 대용량·저비용. 여기서는 KV 오프로드 계층 |
| **PCIe** | PCI Express | CPU와 GPU·NIC 등을 잇는 고속 버스 |
| **NVLink** | — | NVIDIA GPU 사이의 고속 연결 |
| **H100** | — | NVIDIA Hopper 세대 데이터센터 GPU (HBM3 80 GB) |

### 운영 · 지표
| 약어/용어 | 풀이 | 설명 |
| :--- | :--- | :--- |
| **SLA / SLO** | Service Level Agreement / Objective | 서비스 수준 약속 / 목표 (예: TPOT < 30ms) |
| **TCO** | Total Cost of Ownership | 장비 구매(CapEx) + 운영(OpEx) 총소유비용 |
| **QoS** | Quality of Service | 쿠버네티스 pod 등급 (Guaranteed / Burstable / BestEffort) |
| **HA** | High Availability | 고가용성 (장애 시 서비스 지속) |
| **LRU** | Least Recently Used | 가장 오래 안 쓴 항목부터 버리는 캐시 교체 정책 |

---

### 더 읽을거리 (이 저장소)
- [docs/gpu-decode-guide.md](docs/gpu-decode-guide.md): GPU decode 구성의 배포·용량·튜닝
- [docs/deployment-guide.md](docs/deployment-guide.md): 공통 설치 단계 (Envoy, AI Gateway, llm-d Router)
- [docs/nixl-libfabric-efa-guide.md](docs/nixl-libfabric-efa-guide.md): NIXL over AWS EFA
- [docs/llmd-architecture-guide.md](docs/llmd-architecture-guide.md): llm-d 아키텍처 (영문)
- [docs/envoy-gateway-guide.md](docs/envoy-gateway-guide.md): Envoy Gateway (영문)
