import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // The dev overlay parks itself on top of the search field's mic button.
  devIndicators: false,
  images: {
    // Real product photography from Open Food Facts (src/lib/sources/openfoodfacts.ts).
    // The adapter only ever emits URLs on this host, so the pattern is exact.
    remotePatterns: [
      { protocol: 'https', hostname: 'images.openfoodfacts.org', pathname: '/images/products/**' },
    ],
  },
};

export default nextConfig;
