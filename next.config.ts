import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // Derivatives are generated and served through our own gated routes (ADR-003).
  images: { unoptimized: true },
  serverExternalPackages: ["sharp", "pg"],
  poweredByHeader: false,
  outputFileTracingRoot: import.meta.dirname,
};

export default nextConfig;
