"use client";
import { useEffect, useRef } from "react";
import { Chart, registerables, type ChartConfiguration } from "chart.js";
import { useAuth } from "@/lib/auth";
Chart.register(...registerables);

export function ChartView({ config, small }: { config: ChartConfiguration; small?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const { skin } = useAuth();
  const key = JSON.stringify(config.data) + skin;
  useEffect(() => {
    if (!ref.current) return;
    const cs = getComputedStyle(document.documentElement);
    const muted = cs.getPropertyValue("--muted").trim() || "#8b949e";
    const border = cs.getPropertyValue("--border-soft").trim() || "#21262d";
    Chart.defaults.color = muted;
    Chart.defaults.borderColor = border;
    Chart.defaults.font.family = "-apple-system,'Segoe UI','Malgun Gothic',sans-serif";
    const chart = new Chart(ref.current, { ...config, options: { responsive: true, maintainAspectRatio: false, interaction: { mode: "index", intersect: false }, ...config.options } });
    return () => chart.destroy();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return <div className={`chart-box ${small ? "small" : ""}`}><canvas ref={ref} /></div>;
}
export const ACCENT = "#f59e0b"; export const GREEN = "#3fb950"; export const RED = "#f85149"; export const BLUE = "#58a6ff"; export const GRAY = "#8b949e";
