# Deployment Guide: Envoy Gateway & `llm-d` Scheduler

Step-by-step installation instructions for setting up the **Envoy Gateway** data/control plane, the **`llm-d` Endpoint Picker (EPP)** routing layer, and the heterogeneous **`vLLM`** Prefill/Decode worker pools on Kubernetes (Amazon EKS or Bare-Metal OpenShift/K8s).

> **Deploying decode on GPUs instead of Xeon?** Follow this guide with the changes in [gpu-decode-guide.md](gpu-decode-guide.md) §4: use `configs/gpu-decode/`, apply `*-gpu-decode.yaml`, and skip the CPU image build.

---

## Prerequisites

> **AWS EKS:** [`iac/terraform/eks`](../iac/terraform/eks/README.md) or [`iac/cdk/eks`](../iac/cdk/eks/README.md) creates a cluster that meets every AWS prerequisite below: K8s 1.37, GPU/Xeon EFA node groups in one subnet with EFA security-group rules, hugepages, static CPU Manager, NVIDIA + EFA device plugins, and the AWS Load Balancer Controller.

* Kubernetes cluster `v1.32+` (required by Envoy AI Gateway v1.3)
* `kubectl` and `helm` (`v3.14+` with OCI registry support) installed
* A container registry reachable from the cluster (for the Xeon decode image, Step 0)
* Optional: a Hugging Face token (the reference model `Qwen/Qwen3-30B-A3B-Instruct-2507` is not gated)
* Node-level device plugins:
  * **AWS EKS:** NVIDIA device plugin (`nvidia.com/gpu`), AWS EFA device plugin (`vpc.amazonaws.com/efa`)
  * **On-Prem / OCP:** NVIDIA GPU Operator, RDMA shared device plugin (`rdma/roce_gids`), Node Feature Discovery (AMX label)
* Xeon Decode nodes: kubelet **static CPU Manager policy** (for `VLLM_CPU_OMP_THREADS_BIND` core pinning)
* AWS: Xeon decode nodes must be an **EFA-capable size** — `r8i`/`r8id` `48xlarge`, `96xlarge` or metal (`24xlarge` has no EFA). EFA node groups, security group, device plugin and the NIXL LIBFABRIC backend: see [nixl-libfabric-efa-guide.md](nixl-libfabric-efa-guide.md)

> **Status: experimental.** GPU-prefill → CPU-decode over NIXL is an *experimental* vLLM path (heterogeneous `FLASH_ATTN` → `CPU_ATTN` KV layout, `enforce_handshake_compat: false`). Validate end-to-end on your hardware before benchmarking.

---

## Step 0: Decode Image, Namespace, Secret & vLLM ConfigMaps

The stock `vllm/vllm-openai-cpu` image does **not** include NIXL, which the Xeon decode workers need for KV transfer. `docker/Dockerfile.cpu-nixl` adds NIXL with both the UCX (on-prem) and LIBFABRIC (AWS EFA) plugins. Build it once and set the image in `manifests/*/vllm-disagg-pools.yaml` (`<your-registry>/vllm-openai-cpu-nixl:v0.35.0`):

```bash
docker build --platform linux/amd64 -f docker/Dockerfile.cpu-nixl \
  -t <your-registry>/vllm-openai-cpu-nixl:v0.35.0 .
docker push <your-registry>/vllm-openai-cpu-nixl:v0.35.0
```

```bash
kubectl create namespace llm-serving

# Hugging Face token (optional for ungated models; referenced as optional by the vLLM Pods)
kubectl create secret generic hf-token \
  --from-literal=token=<YOUR_HF_TOKEN> \
  -n llm-serving

# vLLM worker configs (see configs/readme.md)
kubectl create configmap vllm-prefill-config \
  --from-file=vllm-prefill.yaml=configs/vllm-prefill.yaml \
  -n llm-serving

kubectl create configmap vllm-decode-config \
  --from-file=vllm-decode.yaml=configs/vllm-decode.yaml \
  -n llm-serving
```

---

## Step 1: Install Envoy Gateway + Envoy AI Gateway (InferencePool support)

Plain Envoy Gateway only routes to an `InferencePool` through an extension server; **Envoy AI Gateway** provides it (and configures `ext_proc` in `FULL_DUPLEX_STREAMED` mode, which the llm-d EPP requires).

```bash
export EG_VERSION=v1.10.1      # Envoy Gateway (AI Gateway v1.3 requires >= v1.10.0)
export AIGW_VERSION=v1.3.0     # Envoy AI Gateway

# 1. Install Envoy Gateway with the AI Gateway extension + InferencePool addon values
helm upgrade --install eg oci://docker.io/envoyproxy/gateway-helm \
  --version ${EG_VERSION} \
  --namespace envoy-gateway-system \
  --create-namespace \
  -f https://raw.githubusercontent.com/envoyproxy/ai-gateway/${AIGW_VERSION}/manifests/envoy-gateway-values.yaml \
  -f https://raw.githubusercontent.com/envoyproxy/ai-gateway/${AIGW_VERSION}/examples/inference-pool/envoy-gateway-values-addon.yaml

kubectl wait --timeout=5m -n envoy-gateway-system \
  deployment/envoy-gateway --for=condition=Available

# 2. Install Envoy AI Gateway (CRDs + controller)
helm upgrade --install aieg-crd oci://docker.io/envoyproxy/ai-gateway-crds-helm \
  --version ${AIGW_VERSION} \
  --namespace envoy-ai-gateway-system \
  --create-namespace

helm upgrade --install aieg oci://docker.io/envoyproxy/ai-gateway-helm \
  --version ${AIGW_VERSION} \
  --namespace envoy-ai-gateway-system \
  --create-namespace

kubectl wait --timeout=5m -n envoy-ai-gateway-system \
  deployment/ai-gateway-controller --for=condition=Available
```

> **Note for AWS EKS:** If Gateway API CRDs are already installed in your cluster (e.g., via AWS VPC Lattice or another controller), append `--skip-crds` to the Envoy Gateway `helm upgrade` command to avoid CRD version conflicts.
>
> The addon uses the `GatewayNamespace` deploy mode, so the Envoy proxy Pods run in `llm-serving` next to the `Gateway`. The `eg` `GatewayClass` is **not** created by the Helm chart; it is applied in Step 5 (`manifests/common/gateway.yaml`).

---

## Step 2: Install the `InferencePool` CRD (GAIE)

Since llm-d Router v1.0, GAIE only hosts the `InferencePool` API (`inference.networking.k8s.io/v1`); `InferenceObjective` moved into llm-d Router and is not used by this reference architecture.

```bash
export GAIE_VERSION=v1.6.2   # Version llm-d Router v1.1.0 is built against

kubectl apply -f https://github.com/kubernetes-sigs/gateway-api-inference-extension/releases/download/${GAIE_VERSION}/v1-manifests.yaml
```

---

## Step 3: Deploy `llm-d` Router (EPP) & `InferencePool` (choose **one** option)

Both options create identical resources — `InferencePool/hetero-vllm-pool`, `Service/hetero-vllm-pool-epp`, the EPP Deployment (EPP + vLLM render sidecar for exact tokenization) and its RBAC. **Do not use both.**

### Option A: Helm (Recommended)
```bash
helm upgrade --install hetero-vllm-pool \
  oci://ghcr.io/llm-d/charts/llm-d-router-gateway \
  --version v1.1.0 \
  --namespace llm-serving \
  -f manifests/common/values-pd.yaml
```
The release name **must** be `hetero-vllm-pool` (it names the `InferencePool` referenced by the `HTTPRoute`).

### Option B: Raw Manifests (no Helm on the target cluster)
`manifests/common/llmd-routing.yaml` is the pre-rendered output of Option A:
```bash
kubectl apply -f manifests/common/llmd-routing.yaml
```

### Validate the scheduler config (optional, recommended after edits)
The EPP can check the plugin config offline without connecting to Kubernetes:
```bash
yq '.router.epp.pluginsCustomConfig."pd-precise.yaml"' manifests/common/values-pd.yaml > /tmp/pd-precise.yaml
docker run --rm -v /tmp/pd-precise.yaml:/cfg.yaml ghcr.io/llm-d/llm-d-router-endpoint-picker:v1.1.0 \
  --validate-config --config-file /cfg.yaml --pool-name hetero-vllm-pool
```

---

## Step 4: Deploy Heterogeneous `vLLM` Worker Pools

Apply the environment-specific `vLLM` worker manifests (GPU Prefill + Intel® Xeon® Decode with the `llm-d` disagg sidecar) and the environment-specific `EnvoyProxy` (`llm-gateway-proxy`):

* **For AWS EKS (EFA + High-Memory Xeon 6 `r8i.48xlarge`, NIXL LIBFABRIC backend — complete [nixl-libfabric-efa-guide.md](nixl-libfabric-efa-guide.md) §3 first):**
  ```bash
  kubectl apply -f manifests/aws-eks/vllm-disagg-pools.yaml
  ```

* **For On-Premises / OCP (RoCEv2 + Xeon 6 MRDIMM + CXL Memory Pooling):**
  ```bash
  kubectl apply -f manifests/on-prem-ocp/vllm-disagg-pools.yaml
  ```

---

## Step 5: Deploy the Gateway & HTTPRoute

```bash
kubectl apply -f manifests/common/gateway.yaml
```

This creates the `eg` `GatewayClass`, the `llm-inference-gw` `Gateway` (bound to `EnvoyProxy/llm-gateway-proxy` for AWS NLB / MetalLB exposure), and the `HTTPRoute` that forwards `/v1/chat/completions` and `/v1/completions` to the `InferencePool`.

---

## Step 6: Verification

Verify that all control plane, data plane, and inference pool components are healthy:

```bash
# 1. Check Envoy Gateway control & proxy pods
kubectl get pods -n envoy-gateway-system

# 2. Check llm-d EPP scheduler, vLLM workers, and InferencePool status
kubectl get pods,inferencepool,gateway,httproute -n llm-serving

# 3. Verify gRPC ext_proc connectivity and KVEvents subscriptions in the EPP
kubectl logs -n llm-serving deploy/hetero-vllm-pool-epp -c epp --tail=50

# 4. Send a test request through the Gateway
export GW_ADDR=$(kubectl get gateway llm-inference-gw -n llm-serving -o jsonpath='{.status.addresses[0].value}')
curl -s http://${GW_ADDR}/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"Qwen/Qwen3-30B-A3B-Instruct-2507","messages":[{"role":"user","content":"Hello"}],"max_tokens":32}'

# 5. Confirm the request was split across Prefill (GPU) and Decode (Xeon) Pods
kubectl logs -n llm-serving -l llm-d.ai/role=decode -c disagg-sidecar --tail=20
```
