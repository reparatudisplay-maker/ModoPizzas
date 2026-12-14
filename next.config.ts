import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: {
    serverActions: {
      bodySizeLimit: "5mb"
    },
    // The workspace filesystem is slow to persist Turbopack's dev cache; avoid
    // long cache compactions that can leave the POS stuck compiling.
    turbopackFileSystemCacheForDev: false
  }
};

export default nextConfig;
