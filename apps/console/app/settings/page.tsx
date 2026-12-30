"use client";
import { Shell } from "@/components/shell";
import SettingsPage from "@/components/pages/settings";
export default function Page() {
  return (<Shell titleKey="settings" perm="settings:view"><SettingsPage /></Shell>);
}
