import {MetadataRoute} from 'next'
import {sanityFetch} from '@/sanity/lib/live'
import {gallerySitemapData, sitemapData} from '@/sanity/lib/queries'
import {projectSlug} from '@/app/gallery/slugify'

/**
 * Builds sitemap.xml. URLs are absolute and pinned to the canonical production
 * domain (www) so they match the canonical tags — pointing Google at the final,
 * non-redirecting URLs. Learn more: https://nextjs.org/docs/app/api-reference/file-conventions/metadata/sitemap
 */

const BASE_URL = 'https://www.steadyfnr.com'

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [allPostsAndPages, galleryProjects] = await Promise.all([
    sanityFetch({query: sitemapData}),
    sanityFetch({query: gallerySitemapData, perspective: 'published', stega: false}),
  ])

  // Hand-built static routes. lastModified is set BY HAND to the date the page's
  // visible content last changed — not the deploy time, which made every deploy
  // claim every page changed and taught crawlers to ignore our dates.
  // Update the matching date when a page's content changes (see
  // marketing/protocols/content-seo.md → "Sitemap dates").
  const STATIC_LAST_MODIFIED = {
    home: '2026-10-12',
    services: '2026-10-16', // last article added to the hub
    gallery: '2026-12-04', // last gallery project added, removed or edited
    contact: '2026-11-25',
    privacy: '2026-11-28', // match LAST_UPDATED in app/privacy/page.tsx
  }
  const now = new Date()
  const routes: MetadataRoute.Sitemap = [
    {
      url: `${BASE_URL}/`,
      lastModified: STATIC_LAST_MODIFIED.home,
      priority: 1,
      changeFrequency: 'monthly',
    },
    {
      url: `${BASE_URL}/services`,
      lastModified: STATIC_LAST_MODIFIED.services,
      priority: 0.8,
      changeFrequency: 'monthly',
    },
    {
      url: `${BASE_URL}/gallery`,
      lastModified: STATIC_LAST_MODIFIED.gallery,
      priority: 0.8,
      changeFrequency: 'weekly',
    },
    {
      url: `${BASE_URL}/contact`,
      lastModified: STATIC_LAST_MODIFIED.contact,
      priority: 0.8,
      changeFrequency: 'yearly',
    },
    {
      url: `${BASE_URL}/privacy`,
      lastModified: STATIC_LAST_MODIFIED.privacy,
      priority: 0.3,
      changeFrequency: 'yearly',
    },
  ]

  // Sanity-managed pages and blog posts.
  if (allPostsAndPages != null && allPostsAndPages.data.length != 0) {
    for (const p of allPostsAndPages.data) {
      switch (p._type) {
        case 'page':
          routes.push({
            url: `${BASE_URL}/${p.slug}`,
            lastModified: p._updatedAt || now,
            priority: 0.8,
            changeFrequency: 'monthly',
          })
          break
        case 'post':
          routes.push({
            url: `${BASE_URL}/posts/${p.slug}`,
            lastModified: p._updatedAt || now,
            priority: 0.5,
            changeFrequency: 'never',
          })
          break
      }
    }
  }

  // Gallery project pages (/gallery/<slug>). lastModified comes from Sanity, so
  // editing a project updates its date automatically. Duplicate slugs are skipped,
  // matching generateStaticParams in app/gallery/[slug]/page.tsx.
  const seenGallerySlugs = new Set<string>()
  for (const project of galleryProjects?.data || []) {
    const slug = projectSlug(project.projectName, project._id)
    if (!slug || seenGallerySlugs.has(slug)) continue
    seenGallerySlugs.add(slug)
    routes.push({
      url: `${BASE_URL}/gallery/${slug}`,
      lastModified: project._updatedAt || now,
      priority: 0.6,
      changeFrequency: 'yearly',
    })
  }

  return routes
}
