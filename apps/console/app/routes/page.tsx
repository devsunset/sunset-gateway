"use client";
import { Shell } from "@/components/shell";
import RoutesPage from "@/components/pages/routes";
export default function Page() {
  return (<Shell titleKey="routes" perm="routes:view"><RoutesPage /></Shell>);
}
