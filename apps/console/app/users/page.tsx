"use client";
import { Shell } from "@/components/shell";
import UsersPage from "@/components/pages/users";
export default function Page() {
  return (<Shell titleKey="users" perm="users:view"><UsersPage /></Shell>);
}
