/**
 * Server-rendered LocalBusiness JSON-LD for Steady Fence & Railing.
 * Must stay a server component (no 'use client', no next/script) so the
 * markup appears in the initial HTML for crawlers.
 *
 * Only include facts visible on the live site. Do not add street address,
 * ratings, or sameAs profiles unless they are published and verifiable.
 * Hours are 24/7 per the owner (Dec 2026).
 */
export default function LocalBusinessSchema() {
  const schema = {
    '@context': 'https://schema.org',
    '@type': 'HomeAndConstructionBusiness',
    '@id': 'https://www.steadyfnr.com',
    name: 'Steady Fence & Railing',
    alternateName: 'steadyfnr.com',
    url: 'https://www.steadyfnr.com',
    logo: 'https://www.steadyfnr.com/icons/logo.png',
    image: 'https://www.steadyfnr.com/icons/logo.png',
    description:
      'Professional fence and railing installation services in the San Francisco Bay Area. Specializing in stair railings, deck rails, guardrails, and custom metalwork with the shortest lead time in the region.',
    telephone: '+1-415-347-3270',
    email: 'sales@steadyfnr.com',
    priceRange: '$$',
    address: {
      '@type': 'PostalAddress',
      addressLocality: 'San Francisco',
      addressRegion: 'CA',
      addressCountry: 'US',
    },
    openingHoursSpecification: [
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: [
          'https://schema.org/Monday','https://schema.org/Tuesday','https://schema.org/Wednesday','https://schema.org/Thursday','https://schema.org/Friday','https://schema.org/Saturday','https://schema.org/Sunday',
        ],
        opens: '00:00',
        closes: '23:59',
      },
    ],
    areaServed: [
      {
        '@type': 'City',
        name: 'San Francisco',
        '@id': 'https://en.wikipedia.org/wiki/San_Francisco',
      },
      {
        '@type': 'City',
        name: 'Oakland',
        '@id': 'https://en.wikipedia.org/wiki/Oakland,_California',
      },
      {
        '@type': 'City',
        name: 'San Jose',
        '@id': 'https://en.wikipedia.org/wiki/San_Jose,_California',
      },
      {
        '@type': 'City',
        name: 'Berkeley',
        '@id': 'https://en.wikipedia.org/wiki/Berkeley,_California',
      },
      {
        '@type': 'City',
        name: 'Palo Alto',
        '@id': 'https://en.wikipedia.org/wiki/Palo_Alto,_California',
      },
      {
        '@type': 'State',
        name: 'California',
      },
    ],
    hasOfferCatalog: {
      '@type': 'OfferCatalog',
      name: 'Railing and Fence Services',
      itemListElement: [
        {
          '@type': 'Offer',
          itemOffered: {
            '@type': 'Service',
            name: 'Stair Railing Installation',
            description:
              'Professional stair railing installation services for interior and exterior stairs in the San Francisco Bay Area.',
          },
        },
        {
          '@type': 'Offer',
          itemOffered: {
            '@type': 'Service',
            name: 'Deck Railing Installation',
            description:
              'Custom deck railing installation and repair services with quick turnaround times.',
          },
        },
        {
          '@type': 'Offer',
          itemOffered: {
            '@type': 'Service',
            name: 'Guardrail Installation',
            description:
              'Safety guardrail installation for residential and commercial properties.',
          },
        },
        {
          '@type': 'Offer',
          itemOffered: {
            '@type': 'Service',
            name: 'Custom Metalwork',
            description:
              'Custom metal fabrication and installation services tailored to your specific needs.',
          },
        },
      ],
    },
  }

  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{__html: JSON.stringify(schema)}}
    />
  )
}
