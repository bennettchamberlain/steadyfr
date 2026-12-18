import type {NextConfig} from 'next'

const nextConfig: NextConfig = {
  env: {
    // Matches the behavior of `sanity dev` which sets styled-components to use the fastest way of inserting CSS rules in both dev and production. It's default behavior is to disable it in dev mode.
    SC_DISABLE_SPEEDY: 'false',
  },
  images: {
    remotePatterns: [new URL('https://cdn.sanity.io/**')],
  },
  // Allow using nodemailer in server components / route handlers
  serverExternalPackages: ['nodemailer'],
  // Permanent redirects for gallery project pages that were removed from Sanity
  // but still receive traffic (including prior google/cpc landings). No clear
  // successor slug exists in git history or the current dataset, so both go to
  // the gallery index. Do not add catch-alls — unknown paths must 404.
  async redirects() {
    return [
      {
        source: '/gallery/san-francisco-custom-victorian-baluster-handrail',
        destination: '/gallery',
        permanent: true,
      },
      {
        source: '/gallery/san-francisco-custom-railing',
        destination: '/gallery',
        permanent: true,
      },
    ]
  },
  // Security headers applied to every response. Deliberately NOT a full CSP yet
  // (a script/style policy would need careful allowlisting of GA/Ads/Meta/Sanity
  // and could silently break tracking — that's a separate, report-only rollout).
  // These four are hardening with no effect on analytics or the pixel.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          // Stop MIME-sniffing: a file is only ever run as its declared type.
          {key: 'X-Content-Type-Options', value: 'nosniff'},
          // Don't leak full URLs to third parties on outbound clicks.
          {key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin'},
          // Turn off browser features the site doesn't use.
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(), usb=(), payment=(), browsing-topics=()',
          },
          // Clickjacking protection that still lets the Sanity Studio frame the
          // site for visual editing / Presentation. frame-ancestors only — no
          // script/style restrictions — so analytics and the Meta pixel are
          // unaffected. (X-Frame-Options can't allowlist a cross-origin editor.)
          {key: 'Content-Security-Policy', value: "frame-ancestors 'self' https://*.sanity.studio"},
        ],
      },
    ]
  },
}

export default nextConfig
