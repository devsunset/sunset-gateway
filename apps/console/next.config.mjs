/** @type {import('next').NextConfig} */
const gateway = (process.env.GATEWAY_INTERNAL_URL || "http://localhost:8280").replace(/\/$/, "");
const nextConfig = {
  output: "standalone",
  reactStrictMode: true,
  async rewrites() {
    return [
      { source: "/api/:path*", destination: `${gateway}/api/:path*` },
      { source: "/gw/:path*", destination: `${gateway}/gw/:path*` },
    ];
  },
};
export default nextConfig;
