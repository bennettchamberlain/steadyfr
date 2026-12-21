import {projectSlug} from '@/app/gallery/slugify'
import type {AllGalleryProjectsQueryResult} from '@/sanity.types'

export const FREMONT_PROJECT_SLUG = 'fremont-horizontal-slat-stair-railing'

export type GalleryProject = AllGalleryProjectsQueryResult[number]

type RelatedPreference = {
  /** Prefer projects tagged with these gallery categories (in order). */
  preferredCategories: string[]
  /** Soft boost when slug/name contains these tokens. */
  preferSlugIncludes?: string[]
  /** Always include these existing slugs when present (e.g. Fremont SEO target). */
  forceIncludeSlugs?: string[]
}

/**
 * Per-post preferences for related gallery links. Only projects that currently
 * exist in Sanity are returned — forceIncludeSlugs that are missing are skipped.
 */
const POST_RELATED_PREFERENCES: Record<string, RelatedPreference> = {
  'kit-cable-rail-vs-custom-cable-rail-what-you-re-actually-paying-for': {
    preferredCategories: ['cable-rail'],
    preferSlugIncludes: ['cable'],
  },
  'what-is-a-railing-top-rail-posts-and-infill-explained': {
    preferredCategories: ['slat', 'cable-rail', 'picket'],
    forceIncludeSlugs: [FREMONT_PROJECT_SLUG],
  },
  'handrail-vs-guardrail-california-code-heights-and-when-you-need-one': {
    preferredCategories: ['slat', 'no-infill', 'cable-rail'],
    preferSlugIncludes: ['stair', 'handrail', 'guardrail'],
    forceIncludeSlugs: [FREMONT_PROJECT_SLUG],
  },
}

const DEFAULT_PREFERENCE: RelatedPreference = {
  preferredCategories: ['cable-rail', 'slat', 'picket'],
  forceIncludeSlugs: [FREMONT_PROJECT_SLUG],
}

function slugFor(project: GalleryProject): string {
  return projectSlug(project.projectName, project._id)
}

function scoreProject(project: GalleryProject, preference: RelatedPreference): number {
  const slug = slugFor(project)
  const name = (project.projectName || '').toLowerCase()
  const categories = project.categories || []
  let score = 0

  preference.preferredCategories.forEach((cat, index) => {
    if (categories.includes(cat)) {
      // Earlier preferred categories score higher.
      score += 100 - index * 10
    }
  })

  for (const token of preference.preferSlugIncludes || []) {
    const t = token.toLowerCase()
    if (slug.includes(t) || name.includes(t)) score += 25
  }

  if (project.featured) score += 5
  // Stable tie-break: lower order / earlier name wins slightly via later sort.
  if (typeof project.order === 'number') score += Math.max(0, 3 - project.order * 0.01)

  return score
}

/**
 * Pick up to `limit` gallery projects for a blog post slug. Selection is
 * deterministic: forced includes first (when they exist), then scored matches,
 * then alphabetical slug fill so unmapped posts still get stable links including
 * Fremont when present.
 */
export function selectRelatedProjects(
  postSlug: string,
  projects: GalleryProject[],
  limit = 3,
): Array<GalleryProject & {slug: string}> {
  if (!projects.length || limit <= 0) return []

  const preference = POST_RELATED_PREFERENCES[postSlug] ?? DEFAULT_PREFERENCE
  const bySlug = new Map(projects.map((p) => [slugFor(p), p]))
  const selected: GalleryProject[] = []
  const selectedIds = new Set<string>()

  const take = (project: GalleryProject | undefined) => {
    if (!project || selectedIds.has(project._id) || selected.length >= limit) return
    selected.push(project)
    selectedIds.add(project._id)
  }

  for (const forced of preference.forceIncludeSlugs || []) {
    take(bySlug.get(forced))
  }

  const ranked = [...projects]
    .filter((p) => !selectedIds.has(p._id))
    .map((p) => ({project: p, score: scoreProject(p, preference), slug: slugFor(p)}))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      return a.slug.localeCompare(b.slug)
    })

  for (const {project} of ranked) {
    take(project)
    if (selected.length >= limit) break
  }

  return selected.map((project) => ({...project, slug: slugFor(project)}))
}
