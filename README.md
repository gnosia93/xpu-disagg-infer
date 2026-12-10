# xpu-disagg-infer

W.I.P 

A reference architecture and reproducible benchmark suite for **Heterogeneous Prefill/Decode Disaggregation** on Kubernetes. This project demonstrates how to decouple compute-bound **Prefill** workloads (on GPUs/Accelerators) from memory-bandwidth-bound **Decode & Long-Context KV Cache** workloads (on Intel® Xeon® processors with AMX and high-capacity DDR5/MRDIMM/CXL memory) to optimize **Inference Economics (TCO, Cost per Million Tokens, and Tokens/sec/Watt)**.


## 🎯 Architecture Overview

Modern LLM inference suffers from a fundamental hardware mismatch:
* **Prefill Phase (Compute-Bound):** Processing long input prompts requires massive parallel matrix multiplication (GEMM), where high-FLOPS GPUs/Accelerators excel to minimize **Time-To-First-Token (TTFT)**.
* **Decode Phase & KV Cache (Memory-Bound):** Generating tokens sequentially and retaining multi-turn/agentic context rapidly exhausts expensive GPU HBM capacity while leaving GPU compute cores underutilized.

### Solution: `llm-d` + `vLLM` + Intel® Xeon® (AMX) & CXL Tiering
Using Kubernetes-native **`llm-d`** for KV-cache-aware routing and **`vLLM`** (`NixlConnector` / `LMCache`) for high-speed KV transfer, this architecture routes requests across heterogeneous compute pools:

![](https://github.com/gnosia93/xpu-disagg-infer/blob/main/images/xpu-disagg-infer-arch.jpg)


## 🚀 Key Capabilities

* **Accelerator-Agnostic Disaggregation:** Orchestrates heterogeneous hardware pools (GPU + Xeon CPU) under a unified Kubernetes `InferencePool` via `llm-d`.
* **Zero-Waste KV Cache Offloading:** Offloads cold/warm KV cache blocks from HBM to high-capacity Xeon DDR5/MRDIMM and CXL memory tiers using `LMCache`, enabling massive context windows (128K–1M+ tokens) without purchasing additional GPUs.
* **Agentic AI & Tool-Use Optimization:** Leverages Xeon CPU cores and hardware-isolated sandboxes (Intel® TDX) for orchestration, MCP tool execution, and vector retrieval alongside LLM token generation.
* **Reproducible TCO & Sustainability Benchmarking:** Built-in telemetry for tracking **TTFT**, **TPOT**, **Tokens/sec/Watt**, and **Cost per Million Tokens**.



## 🛠️ Deployment Targets

This repository supports two reference deployment topologies:

### 1. Cloud Reference (AWS EKS)
* **Orchestration:** Amazon EKS + AWS Gateway API + `llm-d`
* **Prefill Pool:** `p5.48xlarge` / `g6e` (GPU) or `dl2q` (Gaudi)
* **Decode Pool:** `r8i` / `r7i` / `c7i` (Intel® Xeon® with AMX enabled)
* **Interconnect:** AWS EFA (`libfabric` / SRD) with `NixlConnector`

### 2. On-Premises / Sovereign AI Reference (OCP Standard)
* **Orchestration:** Bare-Metal Kubernetes / Red Hat OpenShift + `llm-d`
* **Prefill Pool:** 4U/8U GPU/Gaudi Nodes (Direct-to-Chip Liquid Cooled)
* **Decode Pool:** 2U OCP Xeon® 6 Nodes with MRDIMM + CXL 2.0/3.0 Memory Expansion Drawers
* **Interconnect:** 200G/400G RoCEv2 / InfiniBand
* **Facility Metrics:** Designed for high-density 40–60kW+ racks targeting **PUE 1.15–1.20**


## 📊 Benchmark & TCO Evaluation Matrix

Use `/benchmarks/run_eval.py` to reproduce workload profiles across homogeneous (GPU-only) vs. heterogeneous (GPU Prefill + Xeon Decode/KV Offload) setups.

| Metric | Target Workload | Homogeneous GPU Baseline | Heterogeneous (GPU + Xeon AMX/CXL) | Improvement / Delta |
| :--- | :--- | :---: | :---: | :---: |
| **TTFT (ms)** | Long-Context RAG (32K input) | *TBD* | *TBD* | Parity (Prefill on GPU) |
| **TPOT (ms/token)** | Multi-turn Agentic Chat | *TBD* | *TBD* | *TBD* |
| **Max Concurrent Sessions** | 128K Context Window | *TBD* | *TBD* | **+2.5x – 4.0x** (via CXL/DDR5) |
| **Tokens / sec / Watt** | Rack-level Power Capped | *TBD* | *TBD* | **+XX%** |
| **Cost / 1M Tokens (\$)** | 3-Year TCO (CapEx + OpEx) | *TBD* | *TBD* | **-XX% TCO Reduction** |


## 📂 Repository Structure

```text
├── manifests/
│   ├── aws-eks/            # EKS node groups, EFA device plugin, llm-d Helm values
│   └── on-prem-ocp/        # Bare-metal RDMA, NUMA/CXL memory interleaving configs
├── configs/
│   ├── vllm-prefill.yaml   # vLLM NixlConnector producer configuration
│   └── vllm-decode.yaml    # vLLM AMX + LMCache consumer configuration
├── benchmarks/
│   ├── workloads/          # Synthetic RAG, Long-Context, and MCP Agent traces
│   └── tco_calculator.py   # CapEx, OpEx (PUE/kW), and \$/1M token modeling script
└── docs/
    ├── architecture.md     # Deep-dive on tensor layout & KV transfer mechanics
    └── datacenter-tco.md   # Rack power, DLC cooling, and PUE sizing assumptions
```



## Workload-Driven Hardware Mapping: When to Use GPU vs. Intel® Xeon® for Decode

In standard `llm-d` deployments, both Prefill and Decode typically run on GPUs or dedicated AI accelerators (such as Intel® Gaudi® 3) because High Bandwidth Memory (HBM3/HBM3e) delivers **3–8 TB/s** of bandwidth—essential for ultra-low Time-Per-Output-Token (TPOT) on massive dense models.

However, over-provisioning HBM-heavy accelerators for every workload leads to severe **TCO and power-budget inefficiencies**. Instead of a one-size-fits-all GPU topology, this architecture applies **workload-driven hardware placement** based on model size, context length, and SLA requirements:

### Decision Matrix: Decode & KV Cache Placement

| Workload Profile | Optimal Decode / KV Tier | Architectural Rationale & TCO Impact |
| :--- | :--- | :--- |
| **Frontier Dense Models (`70B–400B+`) with Strict Low-Latency SLAs** | **GPU / Intel® Gaudi® 3** (Decode) + **Xeon CXL/DDR5** (Cold KV Offload) | Large dense models require multi-TB/s HBM bandwidth during Decode to maintain fast TPOT (`< 20–30 ms/token`). GPUs handle active Decode, while **Xeon + CXL memory pooling** acts as a multi-TB Tier-1/Tier-2 KV cache store via `LMCache`, preventing GPU over-provisioning solely for HBM capacity. |
| **Long-Context RAG & Multi-Turn Sessions (`128K–1M+` Tokens)** | **GPU / Gaudi® 3** (Prefill) + **Intel® Xeon® (MRDIMM + CXL)** (Shared KV Pool) | In long-context workflows, KV cache footprint grows linearly with sequence length and quickly exhausts HBM. Offloading warm/cold prefix blocks to CXL-attached memory enables `llm-d` to achieve high cache hit rates across thousands of concurrent sessions at a fraction of HBM cost. |
| **Small Language Models (`SLMs: 7B–32B`) & Sparse MoE Models** | **Intel® Xeon® 6 (AMX + MRDIMM)** (Full Decode Execution) | SLMs and Mixture-of-Experts (MoE) models activate a much smaller parameter footprint per token, fitting comfortably within **MRDIMM (`8,800 MT/s`, ~850 GB/s per socket)** bandwidth limits. Running Decode directly on Xeon AMX eliminates GPU dependency and maximizes **Tokens/sec/Watt** and **Cost per 1M Tokens**. |
| **Agentic AI Orchestration, Tool Use (MCP) & Sandboxes** | **Intel® Xeon® (AMX + Intel® TDX)** | Agentic pipelines spend significant cycles on non-GEMM tasks—JSON parsing, sandboxed code execution, vector DB retrieval, and routing calls. Consolidating lightweight agentic inference alongside tool execution on Xeon eliminates PCIe/network round-trips and provides hardware-level isolation via **Intel® TDX**. |

### Key Takeaway for Capacity Planning
* **Do not** force massive `70B+` dense models onto CPU-only Decode when strict single-stream TPOT SLAs apply.
* **Do** leverage `llm-d` to decouple **capacity-bound KV storage** and **bandwidth-feasible SLM/MoE/Agentic Decode** onto **Intel® Xeon® (AMX + MRDIMM + CXL)**, reserving expensive HBM accelerators strictly for compute-bound Prefill and heavy dense Decode.









## 🚦 Quick Start (Prerequisites)

1. **Hardware / Instance Requirements:**
   * Prefill Node: NVIDIA GPU (Ampere/Hopper+) or Intel® Gaudi® 3
   * Decode Node: **4th Gen Intel® Xeon® Scalable (Sapphire Rapids)** or **Intel® Xeon® 6 (Granite Rapids)** with `AMX` (`amx_bf16`, `amx_int8`) enabled in BIOS/kernel.
2. **Verify Intel® AMX Support on Decode Node:**
   ```bash
   lscpu | grep -o "amx_[a-z0-9]*"
   # Expected output: amx_tile amx_int8 amx_bf16
   ```
3. **Deploy `llm-d` and Heterogeneous `vLLM` Pools:**
   ```bash
   helm upgrade --install llmd-infer ./manifests/aws-eks/llmd-chart \
     -f ./configs/vllm-prefill.yaml \
     -f ./configs/vllm-decode.yaml
   ```


