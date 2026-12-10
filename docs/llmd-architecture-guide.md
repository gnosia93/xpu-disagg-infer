# `llm-d` Architecture & Distributed Inference Guide (`docs/llmd-architecture-guide.md`)

A comprehensive technical guide to **`llm-d`**, the Kubernetes-native distributed LLM inference orchestration framework, how it enables **KV-Cache Aware Routing** and **Heterogeneous Prefill/Decode Disaggregation**, and why it is pivotal for Intel® Xeon® & Gaudi® AI infrastructure.

---

## 1. What is `llm-d`?

**`llm-d`** is an open-source, Kubernetes-native distributed inference scheduler and routing framework built on top of the **Kubernetes Gateway API Inference Extension (GAIE)** and **`vLLM`**.

While `vLLM` excels at maximizing single-node inference throughput, scaling LLM serving across multi-node heterogeneous clusters introduces complex bottlenecks:
* Traditional load balancers (Round-Robin / Least-Connections) ignore **KV Cache locality**, forcing redundant prompt recomputation.
* Running monolithic `vLLM` instances couples compute-bound **Prefill** with memory-bound **Decode**, leading to severe GPU underutilization and poor TCO.

`llm-d` solves this by introducing an **Inference-Aware Control Plane** that routes requests based on real-time KV cache state, queue depth, and hardware specialization.

---

## 2. Core Components & Architecture

`llm-d` decouples cluster-level routing intelligence from engine-level execution:

```text
                        [ Client / Agentic AI Application ]
                                         │
                                         ▼
┌─────────────────────────────────────────────────────────────────────────────────┐
│                       Kubernetes Cluster (EKS / OpenShift)                      │
│                                                                                 │
│  ┌───────────────────────────────────┐      ┌────────────────────────────────┐  │
│  │    Envoy Gateway (Data Plane)     │      │    llm-d EPP (Control Plane)   │  │
│  │  • Terminates HTTP/TLS & Streams  │─────►│  • In-Memory KV Prefix Index   │  │
│  │  • Invokes gRPC ext_proc filter   │◄─────│  • 2-Stage P/D Node Pairing    │  │
│  └─────────────────┬─────────────────┘      └───────────────▲────────────────┘  │
│                    │ (Injects x-prefiller-host-port header) │ (ZMQ KVEvents)    │
│      ┌─────────────┴─────────────┐                          │                   │
│      ▼ (Side-channel Prefill)    ▼ (Primary Stream)         │                   │
│  ┌───────────────────────┐   ┌───────────────────────────┐  │                   │
│  │  vLLM Prefill Worker  │   │    vLLM Decode Worker     │──┘                   │
│  │  (GPU / Gaudi 3)      │   │  (Intel® Xeon® AMX + CXL) │                      │
│  └───────────┬───────────┘   └─────────────▲─────────────┘                      │
│              │     RDMA KV Cache Transfer  │                                    │
│              └───────► (EFA / RoCEv2) ─────┘                                    │
└─────────────────────────────────────────────────────────────────────────────────┘
```

### 1) Endpoint Picker (`EPP` — The Routing Brain)
* Integrates with **Envoy Gateway** via the gRPC External Processing (`ext_proc`) filter.
* Inspects incoming HTTP JSON payloads, tokenizes/hashes prompt prefixes (e.g., 16-token blocks), and maintains a real-time **In-Memory Prefix Tree** across all worker pods.
* Evaluates multiple scoring plugins simultaneously (`prefix-cache-scorer`, `queue-scorer`, `kv-cache-utilization-scorer`) to select the optimal node pair.

### 2) Loose Coupling with `vLLM` (Worker Plane)
`vLLM` remains completely unaware of `llm-d` or cluster topology, interacting via two lightweight, standardized interfaces:
* **Passive State Publishing (`KVEvents` over ZMQ):** Whenever `vLLM` stores or evicts a KV cache block in HBM, DDR5, or CXL memory, it publishes `BlockStored` / `BlockRemoved` events over a ZeroMQ (`tcp://*:5557`) socket. `llm-d` EPP subscribes to these events to keep its cache map synchronized.
* **Header-Driven KV Transfer (`NixlConnector`):** `llm-d` routes the client request to the chosen **Decode Pod** while injecting the target **Prefill Pod IP** (`x-prefiller-host-port`) into the HTTP header. The Decode worker coordinates with the Prefill worker to pull the computed KV tensors directly via RDMA (RoCEv2 or AWS EFA).

---

## 3. End-to-End Request Lifecycle (Disaggregated P/D Mode)

1. **Ingress & Inspection:** A client sends a `POST /v1/chat/completions` request to **Envoy Gateway**. Envoy pauses routing and sends the prompt payload to **`llm-d` EPP** via `ext_proc`.
2. **2-Stage Scheduling:**
   * If a **Decode Node (Intel® Xeon®)** already holds the entire prompt's prefix KV cache in its DDR5/MRDIMM or CXL memory (`100% Cache Hit`), EPP bypasses Prefill completely and routes directly to that Decode node.
   * On a cache miss, EPP pairs an optimal **Prefill Node (GPU/Gaudi)** with a **Decode Node (Xeon)** based on partial prefix matches and queue depth.
3. **Prefill Execution & RDMA Transfer:** The Decode node triggers Prefill on the paired GPU node. Immediately upon completing the prompt forward pass, the Prefill node writes the KV cache tensors directly into the Decode node's system RAM via RDMA (`NIXL` / `UCX`) and frees its HBM.
4. **Token Streaming:** The Decode node generates tokens sequentially using **Intel® AMX** matrix acceleration and streams SSE chunks back to the client through Envoy Gateway.

---

## 4. Why `llm-d` is Strategic for Intel® AI Infrastructure

| Strategic Pillar | Architectural Advantage for Intel® Xeon® & Gaudi® |
| :--- | :--- |
| **Accelerator-Agnostic Adoption** | Unlike proprietary orchestrators (e.g., NVIDIA Dynamo) that lock customers into a single vendor stack, `llm-d` schedules across **heterogeneous pools**—allowing Intel® Xeon® decode nodes to seamlessly pair with existing NVIDIA GPU prefill clusters or Intel® Gaudi® 3 accelerators. |
| **Unlocking CXL & MRDIMM Economics** | By retaining warm/cold KV caches in multi-terabyte **Xeon DDR5/MRDIMM + CXL memory tiers**, `llm-d`'s prefix-aware router turns system RAM into a massive distributed KV cache pool—dramatically increasing cache hit rates for long-context RAG and multi-turn Agentic AI. |
| **Hybrid Cloud Portability** | The exact same `llm-d` EPP and `InferencePool` manifests run identically across **Amazon EKS** and **On-Premises Sovereign AI** clusters, abstracting underlying RDMA (`EFA` vs. `RoCEv2`) and memory (`NVMe` vs. `CXL`) differences. |
