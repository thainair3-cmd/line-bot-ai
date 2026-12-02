/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  experimental: {
    // pdfkit reads its own data files at run time, so it must not be bundled.
    serverComponentsExternalPackages: ["pdfkit", "@vercel/blob"],
    // Fonts are read from disk when the quote PDF is created (LINE webhook).
    outputFileTracingIncludes: { "/api/line-webhook": ["./assets/fonts/**"] },
  },
};

module.exports = nextConfig;
