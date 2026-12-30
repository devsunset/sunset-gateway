"use client";
import { Shell } from "@/components/shell";
import DashboardPage from "@/components/pages/dashboard";
export default function Page() {
  return (<Shell titleKey="dashboard" perm="dashboard:view"><DashboardPage /></Shell>);
}
