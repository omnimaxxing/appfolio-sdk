import type { NextConfig } from 'next';

const config: NextConfig = {
  // The SDK is server-only; keep it out of client bundles entirely.
  serverExternalPackages: ['appfolio-sdk'],
};

export default config;
