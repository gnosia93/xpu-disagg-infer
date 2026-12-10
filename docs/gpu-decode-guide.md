# GPU Decode Variant: Homogeneous P/D with Xeon Host-Memory KV Tier (`docs/gpu-decode-guide.md`)

This guide covers the **GPU-prefill → GPU-decode** variant of this reference architecture. It uses the same `llm-d` routing, Envoy Gateway, and NIXL KV transfer, but decode runs on GPUs. The Intel® Xeon® host CPUs and DRAM of the GPU servers act as a **KV-cache offload tier**.

> **Verified against (2026-12):** vLLM `v0.35.0`, llm-d Router `v1.1.0`, NIXL `v1.5.2`. Unlike GPU → CPU decode ([experimental](../README.md#project-status-gpu--cpu-decode-is-experimental-beta)), every piece of this variant is a supported upstream path. Upstream vLLM has an integration test for this exact connector layout: `MultiConnector(NixlConnector + OffloadingConnector)` on both prefill and decode, in `tests/v1/kv_connector/nixl_integration/run_multi_connector_accuracy_test.sh`. It has still **not been run on live hardware by this project**.

---

## 1. When to Use GPU Decode

| Choose **GPU decode** when… | Choose **Xeon CPU decode** ([default manifests](../manifests/)) when… |
| :--- | :--- |
| Large **dense** models (`70B–400B+`) with strict TPOT SLAs (`< 20–30 ms/token`) that need multi-TB/s HBM bandwidth | SLMs (`7B–32B`) or sparse **MoE** models whose active parameters fit Xeon MRDIMM bandwidth |
| You need a **supported, production path** today | You are evaluating TCO / Tokens-per-Watt and can accept an experimental path |
| **Hybrid-attention (HMA)** models, which GPU → CPU heterogeneous transfer rejects | Standard-attention models |
| You want zero custom images | You can build and maintain `docker/Dockerfile.cpu-nixl` |

This variant maps to the first row of the README's [decision matrix](../README.md#decision-matrix-decode--kv-cache-placement): *GPU decode + Xeon DRAM as the capacity tier for KV cache*.

---

## 2. Architecture

```text
           ┌──────────── llm-d EPP (precise prefix-cache routing) ────────────┐
           │  KV events: HBM blocks -> tier "gpu" (1.0), host DRAM -> "cpu" (0.8)│
           └───────────────┬──────────────────────────────┬────────────────────┘
                           ▼                              ▼
   ┌────────── GPU server (Prefill) ──────────┐  ┌────────── GPU server (Decode) ───────────┐
   │ H100 HBM: active KV                      │  │ disagg sidecar :8000 -> vLLM :8200        │
   │   ▲▼ OffloadingConnector (DMA)           │  │ H100 HBM: active KV                       │
   │ Xeon host DRAM: offloaded prefix KV      │  │   ▲▼ OffloadingConnector (DMA)            │
   └──────────────┬───────────────────────────┘  │ Xeon host DRAM: offloaded prefix KV       │
                  └──── NixlConnector (RDMA: EFA/LIBFABRIC or RoCE/UCX) ──▶└───────────────────────────────────────────┘
```

* **NixlConnector** moves the prompt's KV from the prefill GPU to the decode GPU (GPU → GPU, GPUDirect RDMA).
* **OffloadingConnector** extends each instance's prefix cache into **pinned host DRAM** (`cpu_bytes_to_use`). Completed blocks are copied there with async DMA and promoted back to HBM on a hit, so long multi-turn and RAG prefixes survive HBM eviction. It supports CUDA/ROCm/XPU only, which is why it isn't available on the CPU-decode variant.
* With `self_describing_kv_events: true`, offloaded blocks are published as indexable KV events. The EPP scores them as tier `cpu` (default weight **0.8** vs. `gpu` **1.0**), so a pod holding a prefix in DRAM still attracts the request.

---

## 3. What Differs from the CPU-Decode Default

| Item | CPU decode (default) | GPU decode (this variant) |
| :--- | :--- | :--- |
| vLLM configs | `configs/vllm-{prefill,decode}.yaml` | [`configs/gpu-decode/vllm-{prefill,decode}.yaml`](../configs/gpu-decode/) |
| Manifests | `manifests/<env>/vllm-disagg-pools.yaml` | `manifests/<env>/vllm-disagg-pools-gpu-decode.yaml` |
| Decode image | Custom `vllm-openai-cpu-nixl` | Stock `vllm/vllm-openai:v0.35.0` |
| KV connector | `NixlConnector` | `MultiConnector(NixlConnector + OffloadingConnector)` on **both** P and D |
| `enforce_handshake_compat` | `false` (heterogeneous attention backends) | Default `true` (same GPU attention backend on both sides) |
| `block-size` | `128` (CPU attention: multiple of 32) | `16` (GPU default) |
| KV capacity tier | Xeon DRAM/MRDIMM + CXL as the *primary* KV cache | Xeon host DRAM as an *offload* tier behind HBM |
| AWS decode nodes | `r8i.48xlarge` | `p5.48xlarge` |
| llm-d EPP / Gateway | — | **Unchanged** (`values-pd.yaml`, `gateway.yaml`). Pods use the same `llm-d.ai/role` labels |

> The two variants are **mutually exclusive** in one `InferencePool`. Prefill pods of each variant use different connector, block-size, and handshake settings, so a GPU decode pod and a CPU decode pod cannot share the same prefill pool. To run both, deploy them as separate model pools (separate `InferencePool` and EPP releases).

---

## 4. Deploy

Follow [deployment-guide.md](deployment-guide.md) with these changes.

**Step 0:** skip the decode image build, and create the ConfigMaps from `configs/gpu-decode/`:
```bash
kubectl create configmap vllm-prefill-config \
  --from-file=vllm-prefill.yaml=configs/gpu-decode/vllm-prefill.yaml -n llm-serving
kubectl create configmap vllm-decode-config \
  --from-file=vllm-decode.yaml=configs/gpu-decode/vllm-decode.yaml -n llm-serving
```

**Step 3:** unchanged (same `values-pd.yaml`).

**Step 4:** apply the GPU-decode manifest instead of the default one:
```bash
# AWS EKS (EFA + NIXL LIBFABRIC; complete docs/nixl-libfabric-efa-guide.md §3 first)
kubectl apply -f manifests/aws-eks/vllm-disagg-pools-gpu-decode.yaml
# On-prem / OCP (RoCEv2 + NIXL UCX)
kubectl apply -f manifests/on-prem-ocp/vllm-disagg-pools-gpu-decode.yaml
```
Switching from the CPU-decode variant? Delete its decode Deployment first: `kubectl delete deploy -n llm-serving vllm-decode-xeon-aws` (AWS) or `vllm-decode-xeon-cxl` (on-prem). Then recreate the ConfigMaps (`kubectl create configmap ... --dry-run=client -o yaml | kubectl apply -f -`) and restart the prefill Deployment.

**Step 5–6:** unchanged.

On **AWS** the manifest overrides `--kv-transfer-config` with the full JSON, so NIXL uses `backends: ["LIBFABRIC"]` over EFA. On-prem it uses UCX from the config files.

---

## 5. Sizing

| Parameter | Reference value | Notes |
| :--- | :--- | :--- |
| GPUs per pod | 1 (TP=1) | `Qwen3-30B-A3B` BF16 (~61 GB) fits one 80 GB H100 |
| Pods per `p5.48xlarge` | up to 8 (any P/D mix) | 4 prefill + 4 decode in the reference manifests |
| `cpu_bytes_to_use` | 160 GiB per pod | The total across the node's pods must fit host RAM (2 TiB on `p5.48xlarge`). The manifests request `200Gi` memory per pod |
| EFA per pod (AWS) | 4 | 32 interfaces / 8 GPUs |

**Larger dense models (e.g. `meta-llama/Llama-3.3-70B-Instruct`):** set `tensor-parallel-size: 4` on **both** P and D, raise `nvidia.com/gpu` to `4` and `vpc.amazonaws.com/efa` to `16` per pod, and create the `hf-token` secret (gated model). Change `model`, `topic`, and the two `modelName` fields in `manifests/common/values-pd.yaml`. Keeping P TP = D TP avoids NIXL's heterogeneous-TP constraints.

---

## 6. Verification

```bash
NS=llm-serving
D=$(kubectl get pod -n $NS -l llm-d.ai/role=decode -o name | head -1)

# 1. Both connectors are active on decode (NIXL + Offloading)
kubectl logs -n $NS $D -c vllm-decode | grep -iE 'MultiConnector|NixlConnector|OffloadingConnector' | head

# 2. Remote prefill happened (send a prompt with > 256 uncached tokens)
kubectl logs -n $NS $D -c disagg-sidecar --tail=20

# 3. Offload tier: repeat a long prompt after HBM pressure; the EPP should still route to the pod
#    holding the prefix (check EPP logs / prefix-cache metrics)
kubectl logs -n $NS deploy/hetero-vllm-pool-epp -c epp --tail=50
```

---

## 7. Tuning

* **`cpu_bytes_to_use`**: the size of the DRAM tier. A larger tier keeps more long prefixes (multi-turn, RAG) reusable without recompute.
* **Offload block size**: `kv_connector_extra_config.block_size` of the OffloadingConnector (a multiple of the GPU block size) trades per-transfer overhead against reuse granularity. The default equals the GPU block size.
* **EPP tier weights**: to make DRAM-resident prefixes count as much as HBM, set `indexerConfig.kvCacheBackendConfigs` in `values-pd.yaml` (e.g. `cpu: 1.0`). Then regenerate `llmd-routing.yaml`.
* **P/D decider**: `nonCachedTokens: 256` in `values-pd.yaml`. Below this many uncached tokens, the decode GPU prefills locally, which is cheap on a GPU. Consider raising it for this variant.
