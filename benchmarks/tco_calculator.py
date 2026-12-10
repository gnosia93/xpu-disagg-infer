#!/usr/bin/env python3
"""
Inference Economics & Data Center TCO Calculator
Compares Homogeneous (GPU-only) vs. Heterogeneous Disaggregated (GPU Prefill + Intel Xeon AMX/MRDIMM/CXL Decode)
architectures across CapEx, OpEx (Power & Cooling via PUE), Tokens/sec/Watt, and Cost per 1M Tokens.
"""

from dataclasses import dataclass
import argparse


@dataclass
class ClusterConfig:
    name: str
    capex_usd: float                 # Total hardware acquisition cost (Servers, GPUs, CXL, Networking)
    it_power_kw: float               # Total IT rack power draw in kW
    pue: float                       # Power Usage Effectiveness (e.g., 1.15 for DLC liquid cooling, 1.50 for air)
    throughput_tokens_per_sec: float # Aggregate decode + prefill effective throughput (Tokens/sec)
    utilization_rate: float = 0.75   # Average cluster utilization over lifecycle (0.0 to 1.0)


def calculate_tco(
    cfg: ClusterConfig,
    years: int = 3,
    electricity_cost_per_kwh: float = 0.12,
    facility_space_cost_per_kw_month: float = 150.0,
) -> dict:
    hours_per_year = 24 * 365
    total_hours = hours_per_year * years
    total_months = 12 * years

    # 1. Total Facility Power (IT Power * PUE)
    total_facility_power_kw = cfg.it_power_kw * cfg.pue
    total_kwh_consumed = total_facility_power_kw * total_hours

    # 2. OpEx Calculation (Electricity + Colocation/Facility Space)
    electricity_opex = total_kwh_consumed * electricity_cost_per_kwh
    facility_opex = cfg.it_power_kw * facility_space_cost_per_kw_month * total_months
    total_opex = electricity_opex + facility_opex

    # 3. Total TCO over the evaluation horizon
    total_tco = cfg.capex_usd + total_opex

    # 4. Token Generation & Efficiency Metrics
    effective_tps = cfg.throughput_tokens_per_sec * cfg.utilization_rate
    total_tokens_generated = effective_tps * (total_hours * 3600)
    total_million_tokens = total_tokens_generated / 1_000_000

    cost_per_million_tokens = total_tco / total_million_tokens if total_million_tokens > 0 else 0.0
    # Peak efficiency at the facility meter (IT power x PUE)
    tokens_per_sec_per_watt = (
        cfg.throughput_tokens_per_sec / (total_facility_power_kw * 1000) if total_facility_power_kw > 0 else 0.0
    )

    return {
        "name": cfg.name,
        "capex_usd": cfg.capex_usd,
        "opex_usd": total_opex,
        "total_tco_usd": total_tco,
        "facility_power_kw": total_facility_power_kw,
        "throughput_tps": cfg.throughput_tokens_per_sec,
        "tokens_per_sec_per_watt": tokens_per_sec_per_watt,
        "cost_per_1m_tokens": cost_per_million_tokens,
    }


def print_comparison(baseline: dict, heterogeneous: dict, years: int):
    tco_diff_pct = ((heterogeneous["total_tco_usd"] - baseline["total_tco_usd"]) / baseline["total_tco_usd"]) * 100
    cost_token_diff_pct = (
        (heterogeneous["cost_per_1m_tokens"] - baseline["cost_per_1m_tokens"]) / baseline["cost_per_1m_tokens"]
    ) * 100
    perf_watt_diff_pct = (
        (heterogeneous["tokens_per_sec_per_watt"] - baseline["tokens_per_sec_per_watt"])
        / baseline["tokens_per_sec_per_watt"]
    ) * 100

    print(f"\n{'=' * 78}")
    print(f" LLM INFERENCE ECONOMICS & {years}-YEAR TCO COMPARISON")
    print(f"{'=' * 78}")
    print(f"{'Metric':<34} | {'GPU Baseline':>18} | {'Hetero (GPU+Xeon)':>18}")
    print(f"{'-' * 78}")
    print(f"{'Initial CapEx ($)':<34} | ${baseline['capex_usd']:>17,.0f} | ${heterogeneous['capex_usd']:>17,.0f}")
    print(f"{f'{years}-Yr OpEx (Power + Space) ($)':<34} | ${baseline['opex_usd']:>17,.0f} | ${heterogeneous['opex_usd']:>17,.0f}")
    print(f"{f'Total {years}-Year TCO ($)':<34} | ${baseline['total_tco_usd']:>17,.0f} | ${heterogeneous['total_tco_usd']:>17,.0f}")
    print(f"{'Total Facility Power (kW w/ PUE)':<34} | {baseline['facility_power_kw']:>18.1f} | {heterogeneous['facility_power_kw']:>18.1f}")
    print(f"{'Peak Throughput (Tokens/sec)':<34} | {baseline['throughput_tps']:>18,.0f} | {heterogeneous['throughput_tps']:>18,.0f}")
    print(f"{'Efficiency (Tokens/sec/Watt)':<34} | {baseline['tokens_per_sec_per_watt']:>18.4f} | {heterogeneous['tokens_per_sec_per_watt']:>18.4f}")
    print(f"{'Cost per 1M Tokens ($)':<34} | ${baseline['cost_per_1m_tokens']:>17.4f} | ${heterogeneous['cost_per_1m_tokens']:>17.4f}")
    print(f"{'=' * 78}")
    print(" KEY OUTCOMES:")
    print(f"  • Total TCO Delta          : {tco_diff_pct:+.1f}%")
    print(f"  • Cost / 1M Tokens Delta   : {cost_token_diff_pct:+.1f}%")
    print(f"  • Tokens/sec/Watt Gain     : {perf_watt_diff_pct:+.1f}%")
    print(f"{'=' * 78}\n")


def main():
    parser = argparse.ArgumentParser(description="Simulate Disaggregated LLM Inference TCO")
    parser.add_argument("--years", type=int, default=3, help="TCO evaluation horizon in years (default: 3)")
    parser.add_argument("--kwh-cost", type=float, default=0.12, help="Electricity cost in $/kWh (default: 0.12)")
    parser.add_argument("--util", type=float, default=0.75, help="Average cluster utilization (default: 0.75)")
    parser.add_argument(
        "--space-cost", type=float, default=150.0, help="Facility/colocation cost in $/kW/month (default: 150)"
    )
    args = parser.parse_args()

    if args.years <= 0:
        parser.error("--years must be > 0")
    if not 0.0 < args.util <= 1.0:
        parser.error("--util must be in (0, 1]")
    if args.kwh_cost < 0 or args.space_cost < 0:
        parser.error("--kwh-cost and --space-cost must be >= 0")

    # NOTE: The scenarios below are ILLUSTRATIVE ASSUMPTIONS, not measured results.
    #       Replace CapEx, power and throughput with your own quotes / benchmark data.

    # Scenario 1: Homogeneous GPU Cluster (4x 8-GPU Nodes = 32 GPUs)
    # High CapEx & High Power draw due to over-provisioning GPUs for HBM KV cache capacity
    gpu_baseline = ClusterConfig(
        name="Homogeneous GPU Cluster",
        capex_usd=1_200_000,
        it_power_kw=42.0,
        pue=1.35,
        throughput_tokens_per_sec=18_000,
        utilization_rate=args.util,
    )

    # Scenario 2: Heterogeneous Disaggregated Cluster
    # 1x 8-GPU Node (Prefill only) + 6x Intel Xeon 6 Nodes w/ MRDIMM & CXL Memory Pooling (Decode & KV Offload)
    # Deployed in OCP Liquid-Cooled Rack (PUE 1.15)
    hetero_cluster = ClusterConfig(
        name="Heterogeneous (GPU Prefill + Xeon AMX/CXL Decode)",
        capex_usd=680_000,
        it_power_kw=22.5,
        pue=1.15,
        throughput_tokens_per_sec=16_500,
        utilization_rate=args.util,
    )

    res_base = calculate_tco(
        gpu_baseline,
        years=args.years,
        electricity_cost_per_kwh=args.kwh_cost,
        facility_space_cost_per_kw_month=args.space_cost,
    )
    res_hetero = calculate_tco(
        hetero_cluster,
        years=args.years,
        electricity_cost_per_kwh=args.kwh_cost,
        facility_space_cost_per_kw_month=args.space_cost,
    )

    print_comparison(res_base, res_hetero, years=args.years)


if __name__ == "__main__":
    main()
