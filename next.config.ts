import type { NextConfig } from "next";

const lowMemoryBuild = process.env.CAPYDESK_LOW_MEMORY_BUILD === "1";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  // The dev badge sits on top of the chat composer.
  devIndicators: false,
  partialPrefetching: true,
  // Only the sequential runner may skip the duplicate check after tsc succeeds.
  typescript: {
    ignoreBuildErrors:
      lowMemoryBuild && process.env.CAPYDESK_BUILD_TYPECHECKED === "1",
  },
  ...(lowMemoryBuild
    ? {
        experimental: {
          cpus: 1,
          turbopackPluginRuntimeStrategy: "workerThreads" as const,
          // Release builds start cold, so persisting this cache adds needless I/O.
          turbopackFileSystemCacheForBuild: false,
        },
      }
    : {}),
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
