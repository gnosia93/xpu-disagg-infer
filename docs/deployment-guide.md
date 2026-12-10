# Deployment Guide: Envoy Gateway & `llm-d` Scheduler

Step-by-step Helm installation instructions for setting up the **Envoy Gateway** data/control plane and the **`llm-d` Endpoint Picker (EPP)** routing layer on Kubernetes (Amazon EKS or Bare-Metal OpenShift/K8s).

---

## Prerequisites

* Kubernetes cluster `v1.28+`
* `kubectl` and `helm` (`v3.14+` with OCI registry support) installed
* Target namespace created (`llm-serving`)

---

## Step 1: Install Envoy Gateway (Control & Data Plane)

Install **Envoy Gateway** along with the standard Kubernetes Gateway API CRDs via the official OCI registry.

```bash
# 1. Install Envoy Gateway
helm upgrade --install eg oci://docker.io/envoyproxy/gateway-helm \
  --version v1.10.0 \
  --namespace envoy-gateway-system \
  --create-namespace

# 2. Verify the Envoy Gateway controller is ready
kubectl wait --timeout=5m -n envoy-gateway-system \
  deployment/envoy-gateway --for=condition=Available
```

> **Note for AWS EKS:** If Gateway API CRDs are already installed in your cluster (e.g., via AWS VPC Lattice or another controller), append `--skip-crds` to the `helm upgrade` command to avoid CRD version conflicts.

---

## Step 2: Install Gateway API Inference Extension (GAIE) CRDs

`llm-d` builds upon the upstream Kubernetes **Gateway API Inference Extension** (`InferencePool`, `InferenceModel`). Apply the extension CRDs before deploying the scheduler.

```bash
export GAIE_VERSION=v1.5.0

kubectl apply -f https://github.com/kubernetes-sigs/gateway-api-inference-extension/releases/download/${GAIE_VERSION}/manifests.yaml
```


---

## Step 3: Deploy `llm-d` EPP & `InferencePool`

Deploy the `llm-d` inference scheduler (EPP) bound to the Envoy Gateway provider (`ext_proc`).

### Option A: Standard Quick Install
```bash
helm upgrade --install llmd-scheduler \
  oci://registry.k8s.io/gateway-api-inference-extension/charts/inferencepool \
  --version \${GAIE_VERSION} \
  --namespace llm-serving \
  --create-namespace \
  --set inferencePool.modelServers.matchLabels.app=vllm-worker \
  --set provider.name=envoy
```

### Option B: Heterogeneous Prefill/Decode Disaggregation Mode
To enable split routing between GPU Prefill pools (`role=prefill`) and Intel® Xeon® AMX Decode pools (`role=decode`), pass the custom EPP scoring configuration (`manifests/common/llmd-routing.yaml`):

```bash
helm upgrade --install llmd-scheduler \
  oci://registry.k8s.io/gateway-api-inference-extension/charts/inferencepool \
  --version \${GAIE_VERSION} \
  --namespace llm-serving \
  --create-namespace \
  --set inferencePool.modelServers.matchLabels.app=vllm-worker \
  --set provider.name=envoy \
  -f manifests/common/values-pd.yaml
```

---

## Step 4: Deploy Heterogeneous `vLLM` Worker Pools & Gateway

Apply the environment-specific `vLLM` worker manifests (GPU Prefill + Intel® Xeon® Decode) and the Envoy `Gateway` / `HTTPRoute` resources:

* **For AWS EKS (EFA + High-Memory Xeon + Local NVMe):**
  ```bash
  kubectl apply -f manifests/aws-eks/vllm-disagg-pools.yaml
  kubectl apply -f manifests/common/llmd-routing.yaml
  ```

* **For On-Premises / OCP (RoCEv2 + Xeon 6 MRDIMM + CXL Memory Pooling):**
  ```bash
  kubectl apply -f manifests/on-prem-ocp/vllm-disagg-pools.yaml
  kubectl apply -f manifests/common/llmd-routing.yaml
  ```

---

## Step 5: Verification

Verify that all control plane, data plane, and inference pool components are healthy:

```bash
# 1. Check Envoy Gateway control & proxy pods
kubectl get pods -n envoy-gateway-system

# 2. Check llm-d EPP scheduler, vLLM workers, and InferencePool status
kubectl get pods,inferencepool,gateway,httproute -n llm-serving

# 3. Verify gRPC ext_proc connectivity between Envoy and llm-d EPP
kubectl logs -n llm-serving -l app=llmd-epp --tail=50
```
