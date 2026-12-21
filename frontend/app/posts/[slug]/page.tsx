import type {Metadata, ResolvingMetadata} from 'next'
import {notFound} from 'next/navigation'
import {type PortableTextBlock} from 'next-sanity'
import {Suspense} from 'react'

import ArticleCTA from '@/app/components/ArticleCTA'
import Avatar from '@/app/components/Avatar'
import {MorePosts} from '@/app/components/Posts'
import PortableText from '@/app/components/PortableText'
import RelatedProjects from '@/app/components/RelatedProjects'
import Image from '@/app/components/SanityImage'
import {sanityFetch} from '@/sanity/lib/live'
import {postPagesSlugs, postQuery} from '@/sanity/lib/queries'
import {resolveOpenGraphImage} from '@/sanity/lib/utils'

type Props = {
  params: Promise<{slug: string}>
}

/**
 * Generate the static params for the page.
 * Learn more: https://nextjs.org/docs/app/api-reference/functions/generate-static-params
 */
export async function generateStaticParams() {
  const {data} = await sanityFetch({
    query: postPagesSlugs,
    // Use the published perspective in generateStaticParams
    perspective: 'published',
    stega: false,
  })
  return data
}

/**
 * Generate metadata for the page.
 * Learn more: https://nextjs.org/docs/app/api-reference/functions/generate-metadata#generatemetadata-function
 */
export async function generateMetadata(props: Props, parent: ResolvingMetadata): Promise<Metadata> {
  const params = await props.params
  const {data: post} = await sanityFetch({
    query: postQuery,
    params,
    // Metadata should never contain stega
    stega: false,
  })
  const previousImages = (await parent).openGraph?.images || []
  const ogImage = resolveOpenGraphImage(post?.coverImage)

  return {
    alternates: {canonical: `/posts/${params.slug}`},
    authors:
      post?.author?.firstName && post?.author?.lastName
        ? [{name: `${post.author.firstName} ${post.author.lastName}`}]
        : [],
    title: post?.title,
    description: post?.excerpt,
    openGraph: {
      images: ogImage ? [ogImage, ...previousImages] : previousImages,
    },
  } satisfies Metadata
}

export default async function PostPage(props: Props) {
  const params = await props.params
  const [{data: post}] = await Promise.all([sanityFetch({query: postQuery, params})])

  if (!post?._id) {
    return notFound()
  }

  return (
    <>
      <div className="">
        <div className="container my-12 lg:my-24 grid gap-12">
          <div>
            <div className="pb-6 grid gap-6 mb-6 border-b border-gray-800">
              <div className="max-w-3xl flex flex-col gap-6">
                <h1 className="text-4xl text-white sm:text-5xl lg:text-7xl">{post.title}</h1>
              </div>
              <div className="max-w-3xl flex gap-4 items-center">
                {post.author && post.author.firstName && post.author.lastName && (
                  <Avatar person={post.author} date={post.date} />
                )}
              </div>
            </div>
            <article className="gap-6 grid max-w-4xl">
              <div className="">
                {post?.coverImage && (
                  <Image
                    id={post.coverImage.asset?._ref || ''}
                    alt={post.coverImage.alt || ''}
                    className="rounded-sm w-full"
                    width={1024}
                    height={538}
                    mode="cover"
                    hotspot={post.coverImage.hotspot}
                    crop={post.coverImage.crop}
                  />
                )}
              </div>
              {post.keyTakeaways?.length ? (
                <div className="max-w-2xl rounded-xl border border-gray-700 border-l-4 border-l-sky-500 bg-sky-500/5 px-6 py-5">
                  <PortableText
                    className="prose-sm prose-p:my-1.5 prose-ul:my-2 prose-li:my-0.5"
                    value={post.keyTakeaways as PortableTextBlock[]}
                  />
                </div>
              ) : null}
              {post.content?.length && (
                <PortableText
                  className="max-w-2xl prose-headings:font-medium prose-headings:tracking-tight"
                  value={post.content as PortableTextBlock[]}
                />
              )}
              <ArticleCTA className="mt-14" />
              {await RelatedProjects({postSlug: params.slug})}
              {post.worksCited?.length ? (
                <section className="max-w-2xl mt-10 border-t border-gray-800 pt-6">
                  <h2 className="mb-3 font-mono text-xs uppercase tracking-wider text-gray-500">
                    Works Cited
                  </h2>
                  <PortableText
                    className="prose-sm max-w-none prose-p:my-1 prose-p:text-gray-400"
                    value={post.worksCited as PortableTextBlock[]}
                  />
                </section>
              ) : null}
            </article>
          </div>
        </div>
      </div>
      <div className="border-t border-gray-800 bg-gray-900">
        <div className="container py-12 lg:py-24 grid gap-12">
          <aside>
            <Suspense>{await MorePosts({skip: post._id, limit: 2})}</Suspense>
          </aside>
        </div>
      </div>
    </>
  )
}
