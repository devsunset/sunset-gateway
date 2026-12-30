"use client";
import { Shell } from "@/components/shell";
import MonitoringPage from "@/components/pages/monitoring";
export default function Page() {
  return (<Shell titleKey="monitoring" perm="monitoring:view"><MonitoringPage /></Shell>);
}
