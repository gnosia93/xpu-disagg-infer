```shell
kubectl create configmap vllm-prefill-config \
  --from-file=vllm-prefill.yaml=configs/vllm-prefill.yaml \
  -n llm-serving

kubectl create configmap vllm-decode-config \
  --from-file=vllm-decode.yaml=configs/vllm-decode.yaml \
  -n llm-serving
```
