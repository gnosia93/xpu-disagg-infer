# Hardware & AI Infrastructure Glossary

A concise technical reference covering the memory hierarchy, silicon interconnects, and data center infrastructure concepts used in this repository.

---

## 1. Memory Hierarchy & Interconnects

### DDR5 (Double Data Rate 5 SDRAM)
* **What it is:** The current mainstream server system memory standard attached directly to the CPU's integrated memory controllers (IMC).
* **Role in AI Inference:** Provides high-capacity (up to several terabytes per socket) system RAM at a fraction of the cost of GPU HBM. Used to host model weights for CPU-based inference and serve as the primary Tier-1 offload target for KV caches.

### MRDIMM (Multiplexed Rank DIMM)
* **What it is:** A high-bandwidth server memory module architecture (introduced with Intel® Xeon® 6 processors) that combines two DDR5 ranks behind a multiplexer buffer, allowing the memory module to operate at up to **8,800 MT/s** (and scaling higher in future generations)—significantly faster than standard RDIMMs (6,400 MT/s).
* **Why it matters for LLM Decode:** LLM token generation (Decode) is strictly **memory-bandwidth bound**. MRDIMM increases memory bandwidth per CPU socket by ~30–40% without requiring physical changes to the motherboard DIMM slots, directly boosting `Tokens/sec` on Xeon decode workers.

### HBM (High Bandwidth Memory)
* **What it is:** 3D-stacked DRAM placed directly on the same silicon interposer as a GPU or AI accelerator (e.g., HBM3/HBM3e on NVIDIA H100/H200 or Intel® Gaudi® 3).
* **Trade-off:** Delivers extreme bandwidth (3–8 TB/s) essential for memory-bandwidth-bound **Decode** on large dense models (Prefill is compute-bound and depends mainly on FLOPS), but suffers from strict capacity limits (80GB–192GB per chip) and high manufacturing cost. Over-provisioning GPUs just to gain more HBM for KV cache storage severely degrades TCO.

### CXL (Compute Express Link)
* **What it is:** An open industry-standard interconnect built on top of the **PCIe physical layer** (PCIe Gen5/Gen6) that maintains **cache coherency** between the host CPU, accelerators, and external memory devices (`CXL.mem`, `CXL.cache`, `CXL.io`).
* **Why it matters:** Traditional PCIe devices (like NVMe SSDs) require block-level I/O or explicit DMA copies. CXL allows the CPU to access external memory expansion boxes using standard byte-addressable load/store instructions, just like local DRAM.

### CXL Memory Pooling & Tiering
* **Memory Tiering (CXL Type 3):** Attaching CXL memory expansion modules to a server to create a tiered memory hierarchy:
  * **Tier 0:** GPU HBM (Hot KV cache / active weights)
  * **Tier 1:** Local DDR5 / MRDIMM (Warm KV cache / Decode execution)
  * **Tier 2:** CXL-attached Memory (Cold/Long-context KV cache, up to multi-TB capacity)
* **Memory Pooling (CXL 2.0 / 3.0):** Connecting a shared rack-level CXL memory appliance (via a CXL switch) to multiple compute nodes. Nodes can dynamically allocate or release memory capacity based on workload spikes, eliminating "stranded memory" across the cluster.

---

## 2. Silicon Acceleration & Compute

### Intel® AMX (Advanced Matrix Extensions)
* **What it is:** Dedicated matrix multiplication hardware accelerators built directly into each core of 4th Gen+ Intel® Xeon® Scalable and Xeon® 6 processors. Consists of two components: **Tiles** (2D registers storing sub-matrices) and **TMUL** (Tile Matrix Multiply unit supporting `BF16` and `INT8` operations).
* **Role in Disaggregated Inference:** Enables Xeon CPUs to execute quantized LLM decode steps, RAG embedding models, and small/MoE models efficiently without requiring discrete GPUs.

### Disaggregated Inference (Prefill / Decode Split)
* **What it is:** Separating the two distinct phases of LLM inference onto different hardware pools:
  * **Prefill (Compute-Bound):** Processes the entire input prompt in parallel. Assigned to high-FLOPS GPUs/Accelerators to achieve ultra-low **TTFT (Time-To-First-Token)**.
  * **Decode (Memory-Bandwidth-Bound):** Generates output tokens sequentially one by one. Assigned to high-memory-bandwidth, high-capacity Xeon (MRDIMM + CXL) nodes to maximize concurrent sessions and lower **Cost per Million Tokens**.

### KV Cache Offloading
* **What it is:** Moving Key-Value (KV) attention tensors generated during multi-turn conversations or long-context RAG from expensive GPU HBM to host DDR5/MRDIMM or CXL memory (via frameworks like `LMCache` and `vLLM`), preventing redundant recomputation while preserving HBM for active Prefill batches.

---

## 3. Data Center Networking & Facility Metrics

### RoCEv2 (RDMA over Converged Ethernet v2) & AWS EFA
* **What it is:** Low-latency, kernel-bypass networking protocols (RoCEv2 on-premises; Elastic Fabric Adapter / SRD on AWS) that allow direct memory-to-memory data transfers (RDMA) between nodes without CPU overhead.
* **Role in this Architecture:** Used by `vLLM` connectors (`NixlConnector` / `Mooncake`) to stream KV cache tensors from Prefill GPU nodes to Decode Xeon nodes in milliseconds.

### DLC (Direct-to-Chip Liquid Cooling) & CDU
* **What it is:** High-density AI racks (40kW–100kW+ per rack) exceed the thermal limits of traditional air cooling. **DLC** mounts cold plates directly onto CPUs/GPUs to absorb heat via liquid coolant, while a **CDU (Coolant Distribution Unit)** regulates coolant flow, pressure, and heat exchange to the facility water loop.

### PUE (Power Usage Effectiveness) & Tokens/sec/Watt
* **PUE:** $\text{Total Facility Power} \div \text{IT Equipment Power}$. Traditional air-cooled data centers operate at PUE `1.5–1.8`, whereas modern liquid-cooled OCP racks achieve `1.15–1.20`, drastically reducing cooling OpEx.
* **Tokens/sec/Watt:** The primary efficiency metric for power-constrained data centers, measuring total inference throughput generated per watt of power consumed across the rack.
