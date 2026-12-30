"use client";
import { Shell } from "@/components/shell";
import AiPage from "@/components/pages/ai";
export default function Page() {
  return (<Shell titleKey="ai" perm="ai:view"><AiPage /></Shell>);
}
