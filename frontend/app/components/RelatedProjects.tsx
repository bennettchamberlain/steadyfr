import Link from 'next/link'

import Image from '@/app/components/SanityImage'
import {selectRelatedProjects} from '@/lib/relatedProjects'
import {sanityFetch} from '@/sanity/lib/live'
import {allGalleryProjectsQuery} from '@/sanity/lib/queries'
import type {AllGalleryProjectsQueryResult} from '@/sanity.types'

/**
 * Server-rendered related gallery projects for a blog post. Real
 * `/gallery/<slug>` anchors for internal linking (SEO).
 */
export default async function RelatedProjects({postSlug}: {postSlug: string}) {
  const {data} = await sanityFetch({
    query: allGalleryProjectsQuery,
    // Published perspective so we never link draft-only / removed projects.
    perspective: 'published',
    stega: false,
  })

  const projects = (data ?? []) as AllGalleryProjectsQueryResult
  const related = selectRelatedProjects(postSlug, projects, 3)

  if (related.length === 0) return null

  return (
    <section className="max-w-2xl mt-14 border-t border-gray-800 pt-10">
      <h2 className="text-2xl text-white sm:text-3xl">Related projects</h2>
      <p className="mt-2 text-gray-400">
        See how these ideas show up in finished railing work around the Bay Area.
      </p>
      <ul className="mt-8 grid gap-6 sm:grid-cols-3">
        {related.map((project) => {
          const thumb = project.photoGallery?.[0]
          const href = `/gallery/${project.slug}`
          return (
            <li key={project._id}>
              <Link
                href={href}
                className="group block rounded-lg border border-gray-800 bg-gray-900/60 transition-colors hover:border-gray-600"
              >
                {thumb?.asset?._ref ? (
                  <div className="relative aspect-[4/3] overflow-hidden rounded-t-lg">
                    <Image
                      id={thumb.asset._ref}
                      alt={thumb.alt || project.projectName || 'Project photo'}
                      hotspot={thumb.hotspot ?? undefined}
                      crop={thumb.crop ?? undefined}
                      className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                      width={480}
                      height={360}
                      loading="lazy"
                      sizes="(max-width: 640px) 100vw, 33vw"
                      mode="cover"
                    />
                  </div>
                ) : null}
                <div className="p-4">
                  <span className="text-base font-medium text-white group-hover:text-sky-400 transition-colors">
                    {project.projectName}
                  </span>
                  {project.location ? (
                    <span className="mt-1 block text-sm text-gray-500">{project.location}</span>
                  ) : null}
                </div>
              </Link>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
