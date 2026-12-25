import type { NextConfig } from "next";

const CLOUDRAILS_URL = process.env.NEXT_PUBLIC_CLOUDRAILS_URL || "https://db.echo.oqens.me";

const nextConfig: NextConfig = {
  // Dev only: lets a second browser session on 127.0.0.1 (separate sign-in from
  // localhost) load the app, e.g. to test admin and user side by side.
  allowedDevOrigins: ["127.0.0.1"],
  experimental: {
    agentUpgrade: "security",
  },
  async rewrites() {
    return [
      // Same-origin proxy for the CloudRails DBaaS API (avoids browser CORS).
      {
        source: "/api/dbaas/:path*",
        destination: `${CLOUDRAILS_URL}/api/dbaas/:path*`,
      },
    ];
  },
};

export default nextConfig;
