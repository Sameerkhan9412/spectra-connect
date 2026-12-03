import type { NextConfig } from 'next';
import { securityHeaders } from './src/lib/security-headers';

const nextConfig: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  // Internal workspace packages ship TypeScript source.
  transpilePackages: ['@spectra/config', '@spectra/shared-types', '@spectra/billing-math'],
  async headers() {
    return [
      {
        source: '/:path*',
        headers: securityHeaders(process.env.APP_ENV === 'production'),
      },
    ];
  },
};

export default nextConfig;
