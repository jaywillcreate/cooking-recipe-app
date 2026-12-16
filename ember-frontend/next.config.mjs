/** @type {import('next').NextConfig} */

// Sent with every response. The CSP is deliberately limited to directives that
// can't break rendering (the app relies on inline styles and Next's inline
// bootstrap scripts, which a script-src/style-src policy would need nonces for).
const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
  { key: 'Content-Security-Policy', value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'" },
];

const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  experimental: {
    // Native / heavy server-only packages must not be bundled by Next — keep
    // them external so they load from node_modules at runtime (required on Vercel).
    serverComponentsExternalPackages: ['pg', '@node-rs/argon2', '@anthropic-ai/sdk', 'rss-parser', 'sharp'],
  },
  // No `images.remotePatterns`: the app doesn't use next/image, and a wildcard
  // pattern would turn /_next/image into an open image proxy on our bill.
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};
export default nextConfig;
