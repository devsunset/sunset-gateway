"use client";
import { Shell } from "@/components/shell";
import ClientsPage from "@/components/pages/clients";
export default function Page() {
  return (<Shell titleKey="clients" perm="clients:view"><ClientsPage /></Shell>);
}
