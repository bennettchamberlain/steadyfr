import {MetadataRoute} from 'next'

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: '*',
      allow: '/',
      // /_next/ is intentionally NOT blocked: it serves the CSS, JS and every
      // optimized image (/_next/image). Crawlers need them to render pages and to
      // index our photos. All bots (search + AI) are allowed on purpose (2026-12-04).
      disallow: ['/api/', '/studio/'],
    },
    sitemap: 'https://www.steadyfnr.com/sitemap.xml',
  }
}
