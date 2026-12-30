import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "SUNSET GATEWAY 클라이언트 테스트",
  description: "TypeScript SDK 실제 호출로 게이트웨이 전 기능을 체험하는 웹 클라이언트 테스트 앱",
};
export const dynamic = "force-dynamic";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ko" data-theme="dark" suppressHydrationWarning>
      <body>{children}</body>
    </html>
  );
}
