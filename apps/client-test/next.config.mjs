/** @type {import('next').NextConfig} */
// 게이트웨이 CORS 기본값은 어떤 오리진도 허용하지 않으므로(config.corsOrigins가 비면 origin:false),
// 브라우저에서 게이트웨이 8280을 직접 호출하면 CORS에 막힙니다.
// 콘솔(apps/console)과 같은 방식으로 같은 오리진 프록시(rewrite)를 거칩니다.
// WebSocket은 Next rewrite가 upgrade를 중계하지 못해 게이트웨이 직접 주소로 연결합니다(화면에 표시).
const gateway = (process.env.GATEWAY_INTERNAL_URL || "http://localhost:8280").replace(/\/$/, "");
const nextConfig = {
  output: "standalone",
  reactStrictMode: true,
  // Next 기본 gzip 압축은 SSE 같은 작은 스트림 청크를 버퍼링해 실시간 수신을 막으므로 끕니다.
  // (게이트웨이 자체 응답 압축은 그대로 동작합니다.)
  compress: false,
  // 워크스페이스 SDK(@sunset/gateway-sdk)를 Next가 함께 번들링합니다.
  transpilePackages: ["@sunset/gateway-sdk"],
  async rewrites() {
    return [
      { source: "/gw/:path*", destination: `${gateway}/gw/:path*` },
      { source: "/health", destination: `${gateway}/health` },
      { source: "/ready", destination: `${gateway}/ready` },
    ];
  },
};
export default nextConfig;
