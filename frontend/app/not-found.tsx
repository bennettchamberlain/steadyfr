import Link from 'next/link'
import type {Metadata} from 'next'

export const metadata: Metadata = {
  title: 'Page not found',
  robots: {index: false, follow: true},
}

/**
 * Site-wide 404 page. Rendered (with a real 404 status) whenever a route calls
 * notFound() or no route matches, so made-up URLs don't get indexed.
 */
export default function NotFound() {
  return (
    <section className="py-32 px-4 sm:px-6">
      <div className="max-w-2xl mx-auto text-center">
        <p className="text-sm uppercase tracking-widest text-gray-400 mb-4">404</p>
        <h1 className="text-4xl sm:text-5xl font-bold text-white mb-6 tracking-tight">
          We couldn&apos;t find that page
        </h1>
        <p className="text-lg text-gray-300 font-light mb-10">
          The page you&apos;re looking for doesn&apos;t exist or has moved. Here are a few places to
          start instead.
        </p>
        <div className="flex flex-col sm:flex-row gap-4 justify-center">
          <Link
            href="/#quote-widget"
            className="px-6 py-3 rounded-md bg-white text-gray-950 font-semibold hover:bg-gray-200 transition-colors"
          >
            Get a quote
          </Link>
          <Link
            href="/gallery"
            className="px-6 py-3 rounded-md border border-gray-600 text-white hover:border-gray-400 transition-colors"
          >
            See our work
          </Link>
          <Link
            href="/contact"
            className="px-6 py-3 rounded-md border border-gray-600 text-white hover:border-gray-400 transition-colors"
          >
            Contact us
          </Link>
        </div>
      </div>
    </section>
  )
}
