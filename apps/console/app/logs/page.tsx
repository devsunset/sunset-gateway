"use client";
import { Shell } from "@/components/shell";
import LogsPage from "@/components/pages/logs";
export default function Page() {
  return (<Shell titleKey="logs" perm="logs:view"><LogsPage /></Shell>);
}
