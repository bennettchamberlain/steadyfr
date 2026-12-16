/**
 * Server-rendered WebSite JSON-LD for the homepage only.
 */
export default function WebsiteSchema() {
  const schema = {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: 'Steady Fence & Railing',
    url: 'https://www.steadyfnr.com',
  }

  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{__html: JSON.stringify(schema)}}
    />
  )
}
