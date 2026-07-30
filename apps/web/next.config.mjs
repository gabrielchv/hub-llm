/** @type {import('next').NextConfig} */
const nextConfig = {
  // Workspace packages ship TypeScript source; Next compiles them directly.
  transpilePackages: [
    '@hub/schema',
    '@hub/stores',
    '@hub/match',
    '@hub/agents',
    '@hub/llm',
    '@hub/config',
  ],
  eslint: { ignoreDuringBuilds: true },
  webpack: (config) => {
    // Those packages import siblings as './x.js' so the same source runs unbundled under
    // tsx and Node ESM. Teach the bundler that '.js' may resolve to '.ts'.
    config.resolve.extensionAlias = {
      ...(config.resolve.extensionAlias ?? {}),
      '.js': ['.ts', '.tsx', '.js'],
    }
    return config
  },
}
export default nextConfig
