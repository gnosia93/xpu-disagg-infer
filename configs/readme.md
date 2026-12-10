# configs

> GPU-decode variant (GPU prefill → GPU decode, host-DRAM offload tier): use [`gpu-decode/`](gpu-decode/) instead. See [docs/gpu-decode-guide.md](../docs/gpu-decode-guide.md).

| File | Mounted at | Used by |
| :--- | :--- | :--- |
| `vllm-prefill.yaml` | `/etc/vllm/vllm-prefill.yaml` | GPU Prefill Pods (`vllm-prefill-config`), image `vllm/vllm-openai:v0.35.0` |
| `vllm-decode.yaml` | `/etc/vllm/vllm-decode.yaml` | Xeon Decode Pods (`vllm-decode-config`), image built from `docker/Dockerfile.cpu-nixl` |

`--port` is passed as a container arg in `manifests/*/vllm-disagg-pools.yaml` (Prefill `8000`, Decode `8200` behind the llm-d disagg sidecar on `8000`). Nested YAML mappings such as `kv-transfer-config` are converted to JSON by vLLM's `--config` loader.

Keep these values consistent:
* `model` in both files, the KVEvents `topic` (`kv@<model>`), and `modelName` in `manifests/common/values-pd.yaml` (twice: `tokenizer` and `token-producer`)
* `block-size` in both files (CPU attention requires a multiple of 32; 128 is the CPU default)
* The vLLM version of the Prefill and Decode images (the NIXL handshake checks it)

NIXL transport: `backends: ["UCX"]` here is the on-prem default. The AWS manifest overrides `--kv-transfer-config` with `backends: ["LIBFABRIC"]` for EFA — see [docs/nixl-libfabric-efa-guide.md](../docs/nixl-libfabric-efa-guide.md).

The EPP's `blockSizeTokens` does **not** need to match the engine: llm-d recomputes block keys from tokens.

```shell
kubectl create configmap vllm-prefill-config \
  --from-file=vllm-prefill.yaml=configs/vllm-prefill.yaml \
  -n llm-serving

kubectl create configmap vllm-decode-config \
  --from-file=vllm-decode.yaml=configs/vllm-decode.yaml \
  -n llm-serving
```
