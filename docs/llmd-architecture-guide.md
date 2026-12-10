# `llm-d` Architecture & Distributed Inference Guide (`docs/llmd-architecture-guide.md`)

A comprehensive technical guide to **`llm-d`**, the Kubernetes-native distributed LLM inference orchestration framework, how it enables **KV-Cache Aware Routing** and **Heterogeneous Prefill/Decode Disaggregation**, and why it is pivotal for Intel® Xeon® & Gaudi® AI infrastructure.

---

## 1. What is `llm-d`?

**`llm-d`** is an open-source, Kubernetes-native distributed inference scheduler and routing framework built on top of the **Kubernetes Gateway API Inference Extension (GAIE)** and **`vLLM`**.

> **Naming (v1.0+):** the *llm-d Inference Scheduler* is now the **llm-d Router** ([`llm-d/llm-d-router`](https://github.com/llm-d/llm-d-router)). The EPP core and the `InferenceObjective` API moved from GAIE into that repo; GAIE now only hosts the `InferencePool` API. This repo pins **llm-d Router v1.1.0**.

While `vLLM` excels at maximizing single-node inference throughput, scaling LLM serving across multi-node heterogeneous clusters introduces complex bottlenecks:
* Traditional load balancers (Round-Robin / Least-Connections) ignore **KV Cache locality**, forcing redundant prompt recomputation.
* Running monolithic `vLLM` instances couples compute-bound **Prefill** with memory-bound **Decode**, leading to severe GPU underutilization and poor TCO.

`llm-d` solves this by introducing an **Inference-Aware Control Plane** that routes requests based on real-time KV cache state, queue depth, and hardware specialization.

---

## 2. Core Components & Architecture

`llm-d` decouples cluster-level routing intelligence from engine-level execution:

![llm-d with Envoy Gateway](../images/llm-d-envoy-arch.jpg)

### 1) Endpoint Picker (`EPP` — The Routing Brain)
* Integrates with **Envoy Gateway** via the gRPC External Processing (`ext_proc`) filter.
* Inspects incoming HTTP JSON payloads, tokenizes prompts exactly via a co-located vLLM **render** sidecar (`token-producer`), hashes them into KV blocks (e.g., 16-token blocks), and maintains a real-time **in-memory KV-block index** across all worker pods (`precise-prefix-cache-producer`).
* Evaluates multiple scoring plugins simultaneously (`prefix-cache-scorer`, `queue-scorer`, `kv-cache-utilization-scorer`) to select the optimal Prefill/Decode pair; `prefix-based-pd-decider` + `disagg-profile-handler` decide whether a request needs remote Prefill at all.

### 2) Loose Coupling with `vLLM` (Worker Plane)
`vLLM` remains completely unaware of `llm-d` or cluster topology, interacting via two lightweight, standardized interfaces:
* **Passive State Publishing (`KVEvents` over ZMQ):** Whenever `vLLM` stores or evicts a KV cache block in HBM, DDR5, or CXL memory, it publishes `BlockStored` / `BlockRemoved` events on a ZeroMQ socket it binds on each pod (`tcp://*:5557`, topic `kv@<model>`). The `llm-d` EPP discovers the pods of the `InferencePool` and subscribes to each pod's socket, attributing events to the pod it dialed. Each event carries the storage *medium* (`gpu`, `cpu`, `disk`, ...), which the EPP weights per tier.
* **Header-Driven KV Transfer (`NixlConnector`):** `llm-d` routes the client request to the chosen **Decode Pod** while injecting the target **Prefill Pod** address into the HTTP header (`x-llm-d-prefiller-host-port`). The **`llm-d` disagg sidecar** (`llm-d-router-disagg-sidecar`) in the Decode Pod reads this header, sends the prompt to the Prefill Pod first, then forwards the request to the local Decode `vLLM`, which pulls the computed KV tensors directly via RDMA (RoCEv2 or AWS EFA).

---

## 3. End-to-End Request Lifecycle (Disaggregated P/D Mode)

1. **Ingress & Inspection:** A client sends a `POST /v1/chat/completions` request to **Envoy Gateway**. Envoy pauses routing and sends the prompt payload to **`llm-d` EPP** via `ext_proc`.
2. **2-Stage Scheduling:**
   * EPP first picks the best **Decode Node (Intel® Xeon®)**. If the prompt suffix *not* cached on that node is shorter than `nonCachedTokens` (e.g., 256 tokens, thanks to a prefix already held in DDR5/MRDIMM or CXL memory), the Decode node handles the whole request locally and Prefill is skipped.
   * Otherwise EPP pairs an optimal **Prefill Node (GPU/Gaudi)** with a **Decode Node (Xeon)** based on partial prefix matches and queue depth.
3. **Prefill Execution & RDMA Transfer:** The Decode Pod's routing sidecar triggers Prefill on the paired GPU node. Once the prompt forward pass completes, the Decode worker reads (pulls) the KV cache blocks from the Prefill node's HBM into its own system RAM via RDMA (`NIXL` / `UCX`), after which the Prefill node frees those blocks.
4. **Token Streaming:** The Decode node generates tokens sequentially using **Intel® AMX** matrix acceleration and streams SSE chunks back to the client through Envoy Gateway.

---

## 4. Why `llm-d` is Strategic for Intel® AI Infrastructure

| Strategic Pillar | Architectural Advantage for Intel® Xeon® & Gaudi® |
| :--- | :--- |
| **Accelerator-Agnostic Adoption** | Unlike proprietary orchestrators (e.g., NVIDIA Dynamo) that lock customers into a single vendor stack, `llm-d` schedules across **heterogeneous pools**—allowing Intel® Xeon® decode nodes to seamlessly pair with existing NVIDIA GPU prefill clusters or Intel® Gaudi® 3 accelerators. |
| **Unlocking CXL & MRDIMM Economics** | By retaining warm/cold KV caches in multi-terabyte **Xeon DDR5/MRDIMM + CXL memory tiers**, `llm-d`'s prefix-aware router turns system RAM into a massive distributed KV cache pool—dramatically increasing cache hit rates for long-context RAG and multi-turn Agentic AI. |
| **Hybrid Cloud Portability** | The exact same `llm-d` EPP and `InferencePool` manifests run identically across **Amazon EKS** and **On-Premises Sovereign AI** clusters, abstracting underlying RDMA (`EFA` vs. `RoCEv2`) and memory (`NVMe` vs. `CXL`) differences. |

![CPU memory bus architecture](../images/cpu-bus-arch.jpg)
