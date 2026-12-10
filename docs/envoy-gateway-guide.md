# Envoy Gateway Architecture & Role in AI Inference (`docs/envoy-gateway-guide.md`)

A comprehensive guide to **Envoy Gateway**, why it is the standard L7 data plane for Kubernetes Gateway API Inference Extension (`llm-d`), and how it integrates with cloud load balancers like AWS ALB/NLB.

---

## 1. What is Envoy Gateway?

**Envoy Gateway** is an open-source API Gateway that manages **Envoy Proxy** as a standalone or Kubernetes-based application gateway using the official **Kubernetes Gateway API** standard.

While legacy Kubernetes `Ingress` controllers rely on vendor-specific annotations for basic HTTP routing, Envoy Gateway provides a standardized, expressive, and high-performance L7 traffic management layer built on C++ Envoy Proxy.

### Core Components
Envoy Gateway separates traffic management into two distinct planes:

1. **Control Plane (`envoy-gateway` Deployment):**
   * Watches Kubernetes Gateway API resources (`GatewayClass`, `Gateway`, `HTTPRoute`, `BackendTrafficPolicy`); `InferencePool` backends are delegated to the Envoy AI Gateway extension server.
   * Translates these declarative YAML rules into Envoy's native configuration format and pushes them dynamically via the **xDS API**.
   * Runs as Active-Standby (Leader Election via K8s `Lease`) when scaled to 2+ replicas.
2. **Data Plane (Envoy Proxy Pods, created in the Gateway's own namespace with the `GatewayNamespace` deploy mode used here):**
   * The actual high-performance L7 proxy instances handling live client traffic.
   * Manages TLS termination, HTTP/2, gRPC, Server-Sent Events (SSE for LLM token streaming), rate limiting, and authentication.
   * **Stateless** and horizontally scalable via Horizontal Pod Autoscaler (HPA).

---

## 2. Why Envoy Gateway is Essential for `llm-d` (AI Inference)

Standard Kubernetes `Service` (`kube-proxy`) or traditional L4/L7 load balancers operate on simple algorithms like Round-Robin or Least-Connections. This breaks modern LLM inference architectures where **KV Cache locality** determines latency (TTFT) and cost.

Envoy Gateway solves this through **External Processing (`ext_proc`)**:

> **Note:** Envoy Gateway itself only routes to an `InferencePool` through an extension server. That server is **Envoy AI Gateway**: install Envoy Gateway with the AI Gateway values plus the InferencePool addon (`extensionManager.backendResources` → `inference.networking.k8s.io/v1 InferencePool`), then the AI Gateway controller. See [deployment-guide.md](deployment-guide.md) Step 1. The llm-d EPP requires `ext_proc` body mode `FULL_DUPLEX_STREAMED`, which AI Gateway configures.

```text
[ Client Request (POST /v1/chat/completions) ]
                     │
                     ▼
┌─────────────────────────────────────────────────────────┐
│               Envoy Gateway (Data Plane)                │
│  1. Terminates HTTP/TLS & buffers/streams JSON payload  │
│  2. Invokes gRPC ext_proc filter ───────────────────────┼───► [ llm-d EPP (Scheduler) ]
│  3. Receives target Prefill & Decode Pod IPs            │      • Parses prompt prefix hash
│  4. Routes directly to specific Pod IPs (Bypassing K8s) │      • Checks KV cache & queue depth
└────────────────────┬────────────────────────────────────┘
                     │
       ┌─────────────┴─────────────┐
       ▼                           ▼
[ Prefill Pod (GPU) ]       [ Decode Pod (Intel Xeon) ]
```

### Key Capabilities Enabled by Envoy Gateway:
* **L7 Payload Inspection without Overhead:** Streams the HTTP request body (prompt/messages) to the `llm-d` Endpoint Picker (EPP) via gRPC `ext_proc` so EPP can compute prefix token hashes.
* **Dynamic Endpoint Picking:** Routes requests directly to the exact Pod IP holding the warm KV cache, overriding standard Kubernetes Service load balancing.
* **Long-Lived Streaming Stability:** Natively handles continuous SSE (Server-Sent Events) token streams from Decode workers back to clients without premature connection timeouts.
* **Token-Based Rate Limiting:** Supports advanced AI gateway policies such as rate-limiting users by **Tokens-Per-Minute (TPM)** rather than just Requests-Per-Second (RPS).

---

## 3. Envoy Gateway vs. AWS ALB / NLB (Cloud Integration)

In AWS EKS deployments, **AWS Managed Load Balancers (ALB/NLB)** and **Envoy Gateway** operate at different layers and complement each other:

| Dimension | AWS ALB (Application Load Balancer) | Envoy Gateway (on Amazon EKS) |
| :--- | :--- | :--- |
| **Deployment Layer** | External AWS Managed Infrastructure (Tier-1) | In-Cluster Kubernetes Pods (Tier-2) |
| **Primary Strengths** | Public IP exposure, AWS WAF/Shield DDoS protection, ACM SSL certificate lifecycle | Deep L7 routing, gRPC/SSE streaming, **`ext_proc` integration with `llm-d` EPP** |
| **AI Routing Capability** | **Limited:** Cannot inspect JSON prompt payloads to dynamically route to specific Pod IPs based on KV cache state | **Full Support:** Natively implements Kubernetes Gateway API Inference Extension (`InferencePool`) |

### Recommended Production Topology on AWS EKS
1. **Tier-1 (AWS NLB or ALB):** Sits at the VPC edge to handle public ingress, AWS WAF security rules, and TLS termination. *(Using L4 NLB at Tier-1 avoids double L7 parsing latency).*
2. **Tier-2 (Envoy Gateway HA):** Runs inside EKS across multiple Availability Zones (`replicas >= 2`), executing `llm-d` KV-aware routing and streaming tokens directly from heterogeneous `vLLM` worker pools.

---

## 4. Production High Availability (HA) Best Practices

* **Control Plane HA:** Set `replicas: 2` on the `envoy-gateway` deployment; Kubernetes `Lease` ensures automatic failover without disrupting active proxy traffic.
* **Data Plane HA & Scaling:** Configure `EnvoyProxy` CRD with `replicas >= 2`, `PodAntiAffinity` across nodes/zones, and an HPA triggered by CPU/network throughput.
* **Graceful Drain for Streaming:** Configure `spec.shutdown.drainTimeout` (e.g., `60s–300s`) on the `EnvoyProxy` resource (set to `300s` in this repo) so ongoing long-generation LLM SSE streams finish cleanly during rolling updates.
