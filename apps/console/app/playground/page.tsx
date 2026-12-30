"use client";
import { Shell } from "@/components/shell";
import PlaygroundPage from "@/components/pages/playground";
export default function Page() {
  return (<Shell titleKey="playground" perm="playground:use"><PlaygroundPage /></Shell>);
}
