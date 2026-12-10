# xpu-disagg-infer

W.I.P — ⚠️ GPU-prefill → CPU-decode is **experimental (beta)** in upstream vLLM; see [Project Status](#project-status-gpu--cpu-decode-is-experimental-beta).

A reference architecture and reproducible benchmark suite for **Heterogeneous Prefill/Decode Disaggregation** on Kubernetes. This project demonstrates how to decouple compute-bound **Prefill** workloads (on GPUs/Accelerators) from memory-bandwidth-bound **Decode & Long-Context KV Cache** workloads (on Intel® Xeon® processors with AMX and high-capacity DDR5/MRDIMM/CXL memory) to optimize **Inference Economics (TCO, Cost per Million Tokens, and Tokens/sec/Watt)**.


## 🎯 Architecture Overview

Modern LLM inference suffers from a fundamental hardware mismatch:
* **Prefill Phase (Compute-Bound):** Processing long input prompts requires massive parallel matrix multiplication (GEMM), where high-FLOPS GPUs/Accelerators excel to minimize **Time-To-First-Token (TTFT)**.
* **Decode Phase & KV Cache (Memory-Bound):** Generating tokens sequentially and retaining multi-turn/agentic context rapidly exhausts expensive GPU HBM capacity while leaving GPU compute cores underutilized.

### Solution: `llm-d` + `vLLM` + Intel® Xeon® (AMX) & CXL Tiering
Using Kubernetes-native **`llm-d`** for KV-cache-aware routing and **`vLLM`** (`NixlConnector`) for high-speed KV transfer, this architecture routes requests across heterogeneous compute pools:

![Heterogeneous P/D disaggregation architecture](images/xpu-disagg-infer-arch.jpg)


## 🚀 Key Capabilities

* **Accelerator-Agnostic Disaggregation:** Orchestrates heterogeneous hardware pools (GPU + Xeon CPU) under a unified Kubernetes `InferencePool` via `llm-d`.
* **Zero-Waste KV Cache Offloading:** Offloads cold/warm KV cache blocks from HBM to high-capacity Xeon DDR5/MRDIMM and CXL memory tiers enabling massive context windows (128K–1M+ tokens) without purchasing additional GPUs. *Current implementation:* the Xeon decode pool holds its KV cache directly in DDR5/MRDIMM + CXL (`VLLM_CPU_KVCACHE_SPACE` + `numactl` interleave); vLLM's KV offload connectors (`OffloadingConnector`, LMCache) currently support only GPU/XPU platforms.
* **Agentic AI & Tool-Use Optimization:** Leverages Xeon CPU cores and hardware-isolated sandboxes (Intel® TDX) for orchestration, MCP tool execution, and vector retrieval alongside LLM token generation.
* **Reproducible TCO & Sustainability Benchmarking:** Built-in telemetry for tracking **TTFT**, **TPOT**, **Tokens/sec/Watt**, and **Cost per Million Tokens**.



## 📁 Repository Layout

```text
├── configs/                     # vLLM Prefill/Decode configs (mounted as ConfigMaps)
│   └── gpu-decode/              # GPU-decode variant configs (NIXL + host-DRAM OffloadingConnector)
├── docker/Dockerfile.cpu-nixl   # vLLM CPU image + NIXL (UCX + LIBFABRIC/EFA), required for Xeon decode KV transfer
├── manifests/
│   ├── common/
│   │   ├── values-pd.yaml       # llm-d Router v1.1.0 Helm values: EPP + P/D precise-prefix config + InferencePool
│   │   ├── llmd-routing.yaml    # Generated `helm template` output of values-pd.yaml (raw-manifest alternative)
│   │   └── gateway.yaml         # GatewayClass + Gateway + HTTPRoute
│   ├── aws-eks/                 # EKS worker pools (EFA, p5 GPU + r8i.48xlarge Xeon 6) + NLB EnvoyProxy
│   │                            #   *-gpu-decode.yaml: GPU-decode variant
│   └── on-prem-ocp/             # Bare-metal/OCP worker pools (RoCEv2, Xeon 6 MRDIMM + CXL) + MetalLB EnvoyProxy
│                                #   *-gpu-decode.yaml: GPU-decode variant
├── iac/                         # Infrastructure as Code for the AWS EKS cluster (use either one)
│   ├── terraform/eks/           # Terraform: VPC, GPU (p5) + Xeon (r8i) EFA node groups, NVIDIA/EFA device plugins, LB controller
│   └── cdk/eks/                 # AWS CDK (TypeScript): same cluster
├── benchmarks/tco_calculator.py # Inference economics / TCO model
└── docs/                        # Deployment, llm-d, Envoy Gateway guides & glossary
```

**Quick start:** on AWS, create the cluster with [iac/terraform/eks](iac/terraform/eks/README.md) or [iac/cdk/eks](iac/cdk/eks/README.md), then follow [docs/deployment-guide.md](docs/deployment-guide.md). Background: [llm-d architecture](docs/llmd-architecture-guide.md), [Envoy Gateway](docs/envoy-gateway-guide.md), [NIXL over AWS EFA (LIBFABRIC)](docs/nixl-libfabric-efa-guide.md), [GPU decode variant](docs/gpu-decode-guide.md), [Glossary](docs/glossary.md).

> **Reference stack (verified 2026-12):** llm-d Router `v1.1.0`, vLLM `v0.35.0`, Envoy Gateway `v1.10.1` + Envoy AI Gateway `v1.3.0`, GAIE `InferencePool` `v1.6.2`.
>
> **Reference model:** `Qwen/Qwen3-30B-A3B-Instruct-2507` (sparse MoE, ~3B active parameters per token). It matches the *SLM / sparse MoE → Xeon Decode* row of the decision matrix below and is listed as supported on Xeon 6 by vLLM. Change `model` in `configs/` and `manifests/common/values-pd.yaml` together.
>
> **Experimental (Beta):** GPU-prefill → CPU-decode KV transfer over NIXL is an experimental vLLM path. See [Project Status](#project-status-gpu--cpu-decode-is-experimental-beta) below.

## Project Status: GPU → CPU Decode is Experimental (Beta)

The core idea of this repo is **heterogeneous P/D disaggregation**: prefill on GPUs and decode on Intel® Xeon® CPUs. As of **vLLM `v0.35.0` (2026-12)**, this GPU → CPU KV-transfer path is **experimental**. It is not a validated, production-supported configuration. The manifests here are a **reference design to evaluate**, not a production-ready deployment.

**Evidence from the vLLM source (`v0.35.0`):**
* When a CPU decode worker handshakes with a GPU prefill worker, vLLM logs `[Experimental] CPU_ATTN backend is used, hint heterogeneous attn post process`. It then converts the GPU KV layout for the CPU attention backend (`kv_connector/v1/nixl/validation.py`).
* The NIXL handshake hash includes the attention backend (`FLASH_ATTN` ≠ `CPU_ATTN`). Both sides must set `enforce_handshake_compat: false` to connect, which **disables that safety check**.
* vLLM's NIXL compatibility matrix (`docs/features/nixl_connector_compatibility.md`) lists model features, not a GPU → CPU platform pairing. NIXL connector *unit* tests run on CPU CI agents with mocked transfers, but there is **no upstream end-to-end GPU-prefill → CPU-decode integration test** (`tests/v1/kv_connector/nixl_integration`).

**Known limitations:**

| Area | Limitation | How this repo handles it |
| :--- | :--- | :--- |
| Model architecture | The heterogeneous attention post-process is **rejected for HMA (hybrid attention / hybrid KV-cache) models** | Uses `Qwen3-30B-A3B` (standard attention MoE) |
| Block size | CPU attention requires a **multiple of 32** (default 128). NIXL allows different P/D block sizes only when D is a multiple of P, and not for hybrid models | `block-size: 128` on both pools |
| NIXL on CPU | The stock `vllm/vllm-openai-cpu` image **does not include NIXL** | Custom image [`docker/Dockerfile.cpu-nixl`](docker/Dockerfile.cpu-nixl) |
| Versions | NIXL handshake checks the **vLLM version**; mixed versions fail | Both pools pinned to `v0.35.0`, NIXL `v1.5.2` |
| KV offload on CPU | `OffloadingConnector` supports CUDA/ROCm/XPU only; LMCache in-process mode was removed (LMCache ≥ 0.5.7) | Xeon KV cache lives directly in DRAM/MRDIMM + CXL (`VLLM_CPU_KVCACHE_SPACE`, `numactl`) |
| Transport on CPU | KV is registered straight from host DRAM (no staging buffer); NIXL reserves one core per NUMA node | NUMA-aware binding; LIBFABRIC on EFA ([guide](docs/nixl-libfabric-efa-guide.md)) |
| Routing signal | vLLM reports blocks of the CPU KV cache with medium `GPU` | The llm-d EPP scores both pools as tier `gpu` (default weights) |
| Testing | **Not run on live hardware by this project yet** | Configs were checked against upstream sources only |

**Before relying on it:**
1. Run an end-to-end functional test: a long prompt with remote prefill, compared against a single-node baseline (same output for greedy decoding).
2. Check the decode logs for the `[Experimental] CPU_ATTN` line and for successful NIXL transfers, not just a successful handshake.
3. Re-check this table when upgrading vLLM or NIXL. The experimental status, and the need for `enforce_handshake_compat: false`, may change upstream.

Fallback if GPU → CPU decode is not viable on your stack: use the **[GPU decode variant](docs/gpu-decode-guide.md)**. It keeps the same llm-d routing and runs decode on GPUs (homogeneous P/D), using a fully upstream-supported path, with the GPU servers' Xeon host DRAM as a KV offload tier. Use the Xeon pool for the workloads in the decision matrix that do not need cross-device KV transfer (SLM/MoE serving end-to-end on CPU, agentic/tool execution).

## 🛠️ Deployment Targets

### Decode Pool Options

| Variant | Decode on | KV capacity tier | Status | Configs / Manifests | Guide |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Heterogeneous (default)** | Intel® Xeon® 6 CPU (AMX) | Xeon DRAM/MRDIMM + CXL as the primary KV cache | ⚠️ Experimental (beta) | `configs/`, `manifests/<env>/vllm-disagg-pools.yaml` + `docker/Dockerfile.cpu-nixl` | [deployment-guide.md](docs/deployment-guide.md) |
| **Homogeneous GPU decode** | GPU (H100) | Xeon host DRAM as an offload tier behind HBM (`OffloadingConnector`) | ✅ Upstream-supported path | `configs/gpu-decode/`, `manifests/<env>/vllm-disagg-pools-gpu-decode.yaml` | [gpu-decode-guide.md](docs/gpu-decode-guide.md) |

Both variants share the same llm-d EPP config (`manifests/common/values-pd.yaml`) and Gateway. Pick one per `InferencePool`.

This repository supports two reference deployment topologies:

### 1. Cloud Reference (AWS EKS)
* **Orchestration:** Amazon EKS + AWS Gateway API + `llm-d`
* **Prefill Pool:** `p5.48xlarge` / `g6e` (GPU) or `dl2q` (Gaudi)
* **Decode Pool:** `r8i` / `r8id` (Intel® Xeon® 6 with AMX); EFA requires `48xlarge` or larger
* **Interconnect:** AWS EFA (`libfabric` / SRD) with `NixlConnector` using the NIXL **LIBFABRIC** backend — see [docs/nixl-libfabric-efa-guide.md](docs/nixl-libfabric-efa-guide.md)

### 2. On-Premises / Sovereign AI Reference (OCP Standard)
* **Orchestration:** Bare-Metal Kubernetes / Red Hat OpenShift + `llm-d`
* **Prefill Pool:** 4U/8U GPU/Gaudi Nodes (Direct-to-Chip Liquid Cooled)
* **Decode Pool:** 2U OCP Xeon® 6 Nodes with MRDIMM + CXL 2.0/3.0 Memory Expansion Drawers
* **Interconnect:** 200G/400G RoCEv2 / InfiniBand
* **Facility Metrics:** Designed for high-density 40–60kW+ racks targeting **PUE 1.15–1.20**


## 📊 Benchmark & TCO Evaluation Matrix

Use [`benchmarks/tco_calculator.py`](benchmarks/tco_calculator.py) to model CapEx/OpEx, Tokens/sec/Watt, and Cost per 1M Tokens for homogeneous (GPU-only) vs. heterogeneous (GPU Prefill + Xeon Decode/KV Offload) setups. The built-in scenarios are **illustrative assumptions** — replace them with measured throughput and quoted hardware prices.

```bash
python3 benchmarks/tco_calculator.py --years 3 --kwh-cost 0.12 --util 0.75 --space-cost 150
```

> A workload benchmark runner (`benchmarks/run_eval.py`) for measuring TTFT / TPOT is planned; the *TBD* cells below will be filled from its results.

| Metric | Target Workload | Homogeneous GPU Baseline | Heterogeneous (GPU + Xeon AMX/CXL) | Improvement / Delta |
| :--- | :--- | :---: | :---: | :---: |
| **TTFT (ms)** | Long-Context RAG (32K input) | *TBD* | *TBD* | Parity (Prefill on GPU) |
| **TPOT (ms/token)** | Multi-turn Agentic Chat | *TBD* | *TBD* | *TBD* |
| **Max Concurrent Sessions** | 128K Context Window | *TBD* | *TBD* | **+2.5x – 4.0x** (via CXL/DDR5) |
| **Tokens / sec / Watt** | Rack-level Power Capped | *TBD* | *TBD* | **+XX%** |
| **Cost / 1M Tokens (\$)** | 3-Year TCO (CapEx + OpEx) | *TBD* | *TBD* | **-XX% TCO Reduction** |



## Workload-Driven Hardware Mapping: When to Use GPU vs. Intel® Xeon® for Decode

In standard `llm-d` deployments, both Prefill and Decode typically run on GPUs or dedicated AI accelerators (such as Intel® Gaudi® 3) because High Bandwidth Memory (HBM3/HBM3e) delivers **3–8 TB/s** of bandwidth—essential for ultra-low Time-Per-Output-Token (TPOT) on massive dense models.

However, over-provisioning HBM-heavy accelerators for every workload leads to severe **TCO and power-budget inefficiencies**. Instead of a one-size-fits-all GPU topology, this architecture applies **workload-driven hardware placement** based on model size, context length, and SLA requirements:

### Decision Matrix: Decode & KV Cache Placement

| Workload Profile | Optimal Decode / KV Tier | Architectural Rationale & TCO Impact |
| :--- | :--- | :--- |
| **Frontier Dense Models (`70B–400B+`) with Strict Low-Latency SLAs** — *[GPU decode variant](docs/gpu-decode-guide.md)* | **GPU / Intel® Gaudi® 3** (Decode) + **Xeon CXL/DDR5** (Cold KV Offload) | Large dense models require multi-TB/s HBM bandwidth during Decode to maintain fast TPOT (`< 20–30 ms/token`). GPUs handle active Decode, while **Xeon + CXL memory pooling** acts as a multi-TB Tier-1/Tier-2 KV cache store via vLLM's `OffloadingConnector` (or LMCache), preventing GPU over-provisioning solely for HBM capacity. |
| **Long-Context RAG & Multi-Turn Sessions (`128K–1M+` Tokens)** | **GPU / Gaudi® 3** (Prefill) + **Intel® Xeon® (MRDIMM + CXL)** (Shared KV Pool) | In long-context workflows, KV cache footprint grows linearly with sequence length and quickly exhausts HBM. Offloading warm/cold prefix blocks to CXL-attached memory enables `llm-d` to achieve high cache hit rates across thousands of concurrent sessions at a fraction of HBM cost. |
| **Small Language Models (`SLMs: 7B–32B`) & Sparse MoE Models** | **Intel® Xeon® 6 (AMX + MRDIMM)** (Full Decode Execution) | SLMs and Mixture-of-Experts (MoE) models activate a much smaller parameter footprint per token, fitting comfortably within **MRDIMM (`8,800 MT/s`, ~850 GB/s per socket)** bandwidth limits. Running Decode directly on Xeon AMX eliminates GPU dependency and maximizes **Tokens/sec/Watt** and **Cost per 1M Tokens**. |
| **Agentic AI Orchestration, Tool Use (MCP) & Sandboxes** | **Intel® Xeon® (AMX + Intel® TDX)** | Agentic pipelines spend significant cycles on non-GEMM tasks—JSON parsing, sandboxed code execution, vector DB retrieval, and routing calls. Consolidating lightweight agentic inference alongside tool execution on Xeon eliminates PCIe/network round-trips and provides hardware-level isolation via **Intel® TDX**. |

### Key Takeaway for Capacity Planning
* **Do not** force massive `70B+` dense models onto CPU-only Decode when strict single-stream TPOT SLAs apply.
* **Do** leverage `llm-d` to decouple **capacity-bound KV storage** and **bandwidth-feasible SLM/MoE/Agentic Decode** onto **Intel® Xeon® (AMX + MRDIMM + CXL)**, reserving expensive HBM accelerators strictly for compute-bound Prefill and heavy dense Decode.





