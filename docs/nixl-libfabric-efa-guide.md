# NIXL over AWS EFA with the LIBFABRIC Backend (`docs/nixl-libfabric-efa-guide.md`)

How to run the Prefill → Decode KV-cache transfer (vLLM `NixlConnector`) over **AWS Elastic Fabric Adapter (EFA)** with NIXL's **LIBFABRIC** backend on Amazon EKS, for GPU prefill pods (`p5`) and Intel® Xeon® 6 decode pods (`r8i`).

> **Verified against (2026-12):** vLLM `v0.35.0`, NIXL `v1.5.2` (the vLLM GPU image's pin), AWS EFA installer `1.51.0`, `aws-efa-k8s-device-plugin` chart `v0.5.35`. Sources: NIXL `src/plugins/libfabric/README.md`, vLLM `docs/features/nixl_connector_usage.md` and `docker/Dockerfile`, AWS EC2 EFA documentation.
>
> Nothing in this guide was tested on live hardware. GPU-prefill → CPU-decode NIXL transfer is an **experimental** vLLM path (see [deployment-guide.md](deployment-guide.md)).

---

## 1. Why LIBFABRIC on AWS?

NIXL moves KV blocks through a pluggable transport backend. vLLM uses **UCX** by default.

| | UCX | LIBFABRIC |
| :--- | :--- | :--- |
| Transport | Verbs (RoCEv2 / InfiniBand); EFA SRD transport since UCX 1.19 | OpenFabrics Interfaces (`libfabric`), **`efa` provider** |
| Validation on EFA | Supported in UCX, but not the path AWS documents | **Validated by NIXL on AWS EFA**; AWS's "Get started with EFA and NIXL" guide uses it |
| Multi-rail | Per-UCX configuration | Automatic multi-rail discovery with topology-aware rail selection (hwloc), e.g. across the 32 EFA interfaces of a `p5.48xlarge` |
| Used in this repo | **On-prem** (RoCEv2), the default in `configs/` | **AWS EKS**, an override in `manifests/aws-eks/` |

**Rule:** both ends of a transfer must use the **same backend**. The AWS manifest sets `LIBFABRIC` on the Prefill *and* the Decode Pods.

---

## 2. Component Support

| Component | NIXL LIBFABRIC support | What this repo does |
| :--- | :--- | :--- |
| **GPU prefill image** `vllm/vllm-openai:v0.35.0` | ✅ Ready. Release images are built with `INSTALL_KV_CONNECTORS=true`, which installs the AWS EFA userspace (libfabric under `/opt/amazon/efa`) and checks `libplugin_LIBFABRIC.so` at build time | Uses the stock image |
| **CPU decode image** `vllm/vllm-openai-cpu:v0.35.0` | ❌ No NIXL at all | [`docker/Dockerfile.cpu-nixl`](../docker/Dockerfile.cpu-nixl) adds the EFA userspace, UCX, and NIXL `v1.5.2` built with **both** the UCX and LIBFABRIC plugins. The build fails unless both plugins load |

The LIBFABRIC plugin's CUDA code paths are compile-time optional (`HAVE_CUDA`), so it builds and runs on CPU-only hosts using host-memory (`DRAM_SEG`) buffers. On GPU hosts it requires **GPUDirect RDMA** for GPU (`VRAM_SEG`) buffers.

Plugin build dependencies: **libfabric ≥ 1.21.0** (the AWS EFA installer provides it), **hwloc** and **libnuma**. The Dockerfile installs all three.

---

## 3. EKS Prerequisites

> [`iac/terraform/eks`](../iac/terraform/eks/README.md) and [`iac/cdk/eks`](../iac/cdk/eks/README.md) implement §3.1–3.4: EFA node groups in a single subnet, all-traffic self rules on the shared node security group, the EFA device plugin, and hugepages on the Xeon nodes. The AL2023 NVIDIA AMI reserves hugepages on the GPU nodes itself.

### 3.1 EFA-capable instance types

| Role | Instance | EFA | Notes |
| :--- | :--- | :--- | :--- |
| Prefill | `p5.48xlarge` | 32 EFA interfaces (3,200 Gbps) | 8× H100. The manifest gives each 1-GPU Pod `vpc.amazonaws.com/efa: 4` |
| Decode | `r8i.48xlarge` / `r8id.48xlarge` | ✅ | **`24xlarge` has no EFA**. EFA sizes are `48xlarge`, `96xlarge`, `metal-48xl` and `metal-96xl` |

### 3.2 EFA-enabled node groups
Create the GPU and Xeon node groups with EFA enabled. For example, with `eksctl` (`efaEnabled: true`), which attaches the EFA interfaces and creates a placement group. Keep both node groups in the **same Availability Zone** so EFA traffic stays local.

### 3.3 Security group
EFA traffic requires a security group with **self-referencing rules**: allow *all traffic* inbound **and** outbound to and from the same security group. Attach it to both node groups. Without it, the NIXL handshake over the side channel (TCP 5600) can succeed while the RDMA transfers hang.

### 3.4 EFA device plugin
```bash
helm repo add eks https://aws.github.io/eks-charts
helm upgrade --install aws-efa-k8s-device-plugin eks/aws-efa-k8s-device-plugin \
  --version v0.5.35 -n kube-system
# (add tolerations via --set if your GPU nodes are tainted)

kubectl get nodes -o custom-columns='NODE:.metadata.name,EFA:.status.allocatable.vpc\.amazonaws\.com/efa'
```
The EFA **kernel module** comes from the node AMI (EKS-optimized accelerated AMIs include it). The container images ship only the userspace. The CPU image runs the installer with `--skip-kmod`.

---

## 4. Build the CPU Decode Image

```bash
docker build --platform linux/amd64 -f docker/Dockerfile.cpu-nixl \
  -t <your-registry>/vllm-openai-cpu-nixl:v0.35.0 .
docker push <your-registry>/vllm-openai-cpu-nixl:v0.35.0
```

What the Dockerfile does:
1. Runs the AWS EFA installer `1.51.0` with `-y --skip-kmod --skip-limit-conf --no-verify --skip-mpi --skip-plugin` and checks its SHA256. This installs libfabric (`/opt/amazon/efa`) and rdma-core, the same EFA userspace version as the vLLM GPU image.
2. Builds UCX (`v1.19.x`, verbs) into `/opt/ucx`.
3. Builds the NIXL `v1.5.2` wheel with `-Ducx_path=/opt/ucx -Dlibfabric_path=/opt/amazon/efa`. It then installs the `nixl==1.5.2` meta package, which maps `nixl._api` (what vLLM imports) to the CPU-built backend.
4. **Fails the build** unless `get_plugin_list()` contains both `UCX` and `LIBFABRIC`.

Keep `NIXL_VERSION` and `VLLM_VERSION` equal to the GPU image. The NIXL handshake checks the vLLM version.

---

## 5. vLLM Configuration

The shared `configs/vllm-*.yaml` default to UCX for on-prem. On AWS, the manifest passes the **full** `--kv-transfer-config` JSON, which replaces the config-file value:

```yaml
# Prefill (GPU)
- "--kv-transfer-config"
- '{"kv_connector":"NixlConnector","kv_role":"kv_both","kv_buffer_device":"cuda","kv_connector_extra_config":{"backends":["LIBFABRIC"],"enforce_handshake_compat":false}}'
# Decode (Xeon)
- "--kv-transfer-config"
- '{"kv_connector":"NixlConnector","kv_role":"kv_both","kv_buffer_device":"cpu","kv_connector_extra_config":{"backends":["LIBFABRIC"],"enforce_handshake_compat":false}}'
```

> Do **not** use dotted overrides like `--kv-transfer-config.kv_connector_extra_config.backends+ LIBFABRIC` on top of the config file. vLLM re-emits dotted keys as a *new* JSON value that replaces the config-file mapping, so the other keys are lost; and `+` *appends* to a list. Pass the complete JSON instead. vLLM logs a `duplicate keys` warning for the override, which is expected.

Pod settings in `manifests/aws-eks/vllm-disagg-pools.yaml`:

| Setting | Prefill | Decode | Why |
| :--- | :---: | :---: | :--- |
| `vpc.amazonaws.com/efa` | `4` | `1` | EFA interfaces from the device plugin |
| `FI_PROVIDER=efa` | ✅ | ✅ | Restrict libfabric to the EFA provider |
| `FI_EFA_USE_DEVICE_RDMA=1` | ✅ | — | GPUDirect RDMA for GPU buffers |
| `IPC_LOCK` capability | ✅ | ✅ | RDMA memory registration (pinning) |
| `VLLM_NIXL_SIDE_CHANNEL_HOST=<podIP>` | ✅ | ✅ | NIXL metadata handshake (TCP 5600) |

---

## 6. Verification

```bash
NS=llm-serving
P=$(kubectl get pod -n $NS -l llm-d.ai/role=prefill -o name | head -1)
D=$(kubectl get pod -n $NS -l llm-d.ai/role=decode  -o name | head -1)

# 1. EFA devices are visible in both Pods
kubectl exec -n $NS $P -c vllm-prefill -- /opt/amazon/efa/bin/fi_info -p efa | grep -m3 -E 'provider|domain'
kubectl exec -n $NS $D -c vllm-decode  -- /opt/amazon/efa/bin/fi_info -p efa | grep -m3 -E 'provider|domain'

# 2. NIXL has the LIBFABRIC plugin in both images
for t in "$P vllm-prefill" "$D vllm-decode"; do set -- $t
  kubectl exec -n $NS $1 -c $2 -- python3 -c \
    "from nixl._api import nixl_agent,nixl_agent_config; print(nixl_agent('chk',nixl_agent_config(backends=[])).get_plugin_list())"
done

# 3. vLLM started NixlConnector with LIBFABRIC (look for the backend and handshake lines)
kubectl logs -n $NS $P -c vllm-prefill | grep -iE 'nixl|libfabric' | head
kubectl logs -n $NS $D -c vllm-decode  | grep -iE 'nixl|libfabric' | head

# 4. Send a long prompt (> nonCachedTokens=256 uncached tokens) so the EPP chooses remote prefill,
#    then confirm the sidecar ran the prefill leg and the decode Pod received KV
kubectl logs -n $NS $D -c disagg-sidecar --tail=20
```

---

## 7. Tuning (NIXL LIBFABRIC plugin)

| Variable | Default | Effect |
| :--- | :--- | :--- |
| `NIXL_LIBFABRIC_MAX_BW_PER_DRAM_SEG` | Auto (PCIe topology) | Bandwidth cap in Gbps for host-memory (`DRAM_SEG`) buffers, e.g. the Xeon decode KV cache. It sets how many rails of the buffer's NUMA node are used. Raise it only if the auto value under-uses the available EFA bandwidth |
| `NIXL_LIBFABRIC_STRIPING_THRESHOLD` | `131072` (128 KiB) | Transfers at least this size are striped across all selected rails |
| `NIXL_LIBFABRIC_NICS` | `rdma` | `rdma` or `converged` EFA devices on GPU hosts. **Set the same value on every agent.** Agents on different device kinds may sit on separate networks and fail to transfer. Ignored on hosts without GPUs (the Xeon decode nodes) |
| `NIXL_LIBFABRIC_DMABUF_MAPPING` | `auto` | CUDA dmabuf mapping for GPU buffers (`auto`, `pcie`, `default`, `off`) |

Because KV is registered directly from host DRAM on the decode side, run decode with NUMA-aware CPU binding (`VLLM_CPU_OMP_THREADS_BIND=auto`). The plugin then picks the EFA rails attached to the NUMA node that holds the KV buffer.

---

## 8. Troubleshooting

| Symptom | Likely cause / fix |
| :--- | :--- |
| `fi_info -p efa` shows nothing in the Pod | No `vpc.amazonaws.com/efa` limit on the container; device plugin not running on the node; instance size without EFA (e.g. `r8i.24xlarge`); node group created without EFA |
| vLLM: backend `LIBFABRIC` not found / plugin missing | Decode Pod is running the stock CPU image instead of `vllm-openai-cpu-nixl`; image built with a different `libfabric_path` |
| NIXL handshake OK, transfers hang or time out | Security group lacks the self-referencing all-traffic rules (3.3); node groups in different AZs or placement groups |
| Handshake rejected (compatibility hash mismatch) | Prefill and Decode on different vLLM versions, or `enforce_handshake_compat: false` missing on one side, or different `backends` values on the two sides |
| Memory registration fails (`ENOMEM` / `fi_mr_reg`) | Missing `IPC_LOCK` or low memlock limit. EFA requires **hugepages**: check `kubectl get nodes -o custom-columns=NAME:.metadata.name,HP:.status.allocatable.hugepages-2Mi` and that the Pod requests `hugepages-2Mi` (the AWS manifests request `5120Mi`). As a last resort, `FI_EFA_USE_HUGE_PAGE=0` |
| GPU-side registration fails on prefill | GPUDirect RDMA not available on the node (driver/AMI); check `FI_EFA_USE_DEVICE_RDMA=1` |

### Fall back to UCX
Remove the two `--kv-transfer-config` overrides from `manifests/aws-eks/vllm-disagg-pools.yaml`. Both pools then use `backends: ["UCX"]` from `configs/`. UCX ≥ 1.19 has an EFA SRD transport, but AWS documents LIBFABRIC as the EFA path for NIXL.
