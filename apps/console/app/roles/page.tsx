"use client";
import { Shell } from "@/components/shell";
import RolesPage from "@/components/pages/roles";
export default function Page() {
  return (<Shell titleKey="roles" perm="roles:view"><RolesPage /></Shell>);
}
