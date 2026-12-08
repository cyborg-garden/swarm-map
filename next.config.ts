import type { NextConfig } from "next";

// The desktop app (desktop/) ships a self-contained server. `next start`, which
// a headless install runs under pm2, refuses a standalone build, so the mode is
// opt-in: only desktop/scripts/stage-server.mjs sets SWARM_MAP_DESKTOP.
const desktopBuild = process.env.SWARM_MAP_DESKTOP === '1'

const nextConfig: NextConfig = {
  ...(desktopBuild ? { output: 'standalone' as const, outputFileTracingRoot: __dirname } : {}),
  allowedDevOrigins: (process.env.ALLOWED_DEV_ORIGINS || '').split(',').filter(Boolean),
  // The app does not use next/image. Pin the image optimiser to its
  // narrowest settings so /_next/image never fetches remote URLs or
  // decodes SVG (the parser behind GHSA-2464-fhr4-w9xw).
  images: {
    dangerouslyAllowSVG: false,
    remotePatterns: [],
  },
};

export default nextConfig;
