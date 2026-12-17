import {NextRequest, NextResponse} from 'next/server'
import nodemailer from 'nodemailer'
import {createWebsiteLead} from '@/lib/notionLead'
import type {LeadUtm} from '@/lib/adClickIds'
import {clientIpFrom} from '@/lib/clientIp'
import {sendMetaLead} from '@/lib/metaCapi'

// Ensure this route uses the Node.js runtime so we can use nodemailer
export const runtime = 'nodejs'

interface QuoteEmailData {
  website?: string // honeypot — real users leave this empty; bots fill it
  name: string
  contact: string
  phone?: string
  zipcode: string
  style: string
  infill: string
  picketStyle?: string
  railingEnd?: string
  materials: {
    topRailFeet: number
    stanchionCount: number
    picketCount: number
    cableFeet: number
    slatFeet: number
  }
  price: {
    materials: number
    labor: number
    install: number
    total: number
  }
  sections: Array<{
    id: string
    lengthFeet: number
    type: string
  }>
  diagramImage: string // Base64 encoded image
  // Ad click ids + campaign tags captured on the landing page (attribution).
  gclid?: string
  gbraid?: string
  wbraid?: string
  fbclid?: string
  utm?: LeadUtm
  firstTouch?: string // first-touch channel (how they first found us)
  lastTouch?: string // last-touch channel (what brought them back to convert)
  metaEventId?: string // shared with the browser Meta Pixel Lead for dedup
}

// Brevo SMTP credentials come from environment variables (Vercel project settings,
// or .env.local when running locally). Never hardcode them here.
const BREVO_SMTP_USER = process.env.BREVO_SMTP_USER
const BREVO_SMTP_PASS = process.env.BREVO_SMTP_PASS

// Create transporter for Brevo SMTP
// Only created when both credentials are set, so a missing variable returns an
// error response from POST instead of crashing the route.
// Note: Removed debug: true and logger: true as they can prevent actual email sending
const transporter =
  BREVO_SMTP_USER && BREVO_SMTP_PASS
    ? nodemailer.createTransport({
        host: 'smtp-relay.brevo.com',
        port: 587,
        secure: false, // true for 465, false for other ports
        auth: {
          user: BREVO_SMTP_USER,
          pass: BREVO_SMTP_PASS,
        },
        // Enable TLS
        requireTLS: true,
        tls: {
          // Verify the SMTP server's TLS certificate so the connection can't be
          // silently MITM'd (Brevo presents a valid cert).
          rejectUnauthorized: true,
        },
      })
    : null

function generateEmailHTML(data: QuoteEmailData): string {
  const styleLabel = data.style === 'victorian' ? 'Victorian Top Rail' : 'Rectangle Top Rail'
  
  const infillLabelMap: Record<string, string> = {
    none: 'No pickets / infill',
    pickets: 'Vertical pickets',
    twistedPickets: 'Twisted pickets',
    ornamentalPickets: 'Extra ornamental pickets',
    cable: 'Cable rail',
    slats: 'Horizontal slats',
  }
  
  const infillLabel = infillLabelMap[data.infill] || data.infill
  
  const usesPickets =
    data.infill === 'pickets' || data.infill === 'twistedPickets' || data.infill === 'ornamentalPickets'
  
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Your Railing Quote - Steady Fence & Railing</title>
</head>
<body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background-color: #0d0e12; color: #ffffff;">
  <table role="presentation" style="width: 100%; border-collapse: collapse; background-color: #0d0e12;">
    <tr>
      <td style="padding: 40px 20px;">
        <table role="presentation" style="max-width: 600px; margin: 0 auto; background-color: #1b1d27; border-radius: 8px; overflow: hidden; border: 1px solid #252837;">
          <!-- Header -->
          <tr>
            <td style="padding: 40px 30px; background: linear-gradient(135deg, #1b1d27 0%, #252837 100%); text-align: center; border-bottom: 2px solid #383d51;">
              <h1 style="margin: 0; font-size: 28px; font-weight: bold; color: #ffffff; letter-spacing: -0.5px;">
                STEADY FENCE & RAILING
              </h1>
              <p style="margin: 10px 0 0; font-size: 14px; color: #9499ad;">
                San Francisco Bay Area
              </p>
            </td>
          </tr>
          
          <!-- Main Content -->
          <tr>
            <td style="padding: 40px 30px;">
              <h2 style="margin: 0 0 20px; font-size: 24px; font-weight: 600; color: #ffffff;">
                Your Railing Quote
              </h2>
              
              <p style="margin: 0 0 30px; font-size: 16px; line-height: 1.6; color: #bbbdc9;">
                Thank you for requesting a quote! Below are the details of your custom railing configuration.
              </p>
              
              <!-- Diagram Image -->
              ${data.diagramImage ? `
              <div style="margin: 30px 0; text-align: center; background-color: #0d0e12; padding: 20px; border-radius: 8px; border: 1px solid #252837;">
                <img src="cid:railing-diagram" alt="Railing Diagram" style="max-width: 100%; height: auto; border-radius: 4px; display: block; margin: 0 auto;" />
              </div>
              ` : ''}
              
              <!-- Customer Information -->
              <div style="margin: 30px 0; padding: 20px; background-color: #252837; border-radius: 8px; border: 1px solid #383d51;">
                <h3 style="margin: 0 0 15px; font-size: 18px; font-weight: 600; color: #ffffff;">
                  Contact Information
                </h3>
                <table role="presentation" style="width: 100%; border-collapse: collapse;">
                  ${data.name ? `
                  <tr>
                    <td style="padding: 8px 0; color: #9499ad; font-size: 14px; width: 120px;">Name:</td>
                    <td style="padding: 8px 0; color: #ffffff; font-size: 14px; font-weight: 500;">${data.name}</td>
                  </tr>
                  ` : ''}
                  ${data.contact ? `
                  <tr>
                    <td style="padding: 8px 0; color: #9499ad; font-size: 14px;">Contact:</td>
                    <td style="padding: 8px 0; color: #ffffff; font-size: 14px; font-weight: 500;">${data.contact}</td>
                  </tr>
                  ` : ''}
                  ${data.phone ? `
                  <tr>
                    <td style="padding: 8px 0; color: #9499ad; font-size: 14px;">Phone:</td>
                    <td style="padding: 8px 0; color: #ffffff; font-size: 14px; font-weight: 500;">${data.phone}</td>
                  </tr>
                  ` : ''}
                  ${data.zipcode ? `
                  <tr>
                    <td style="padding: 8px 0; color: #9499ad; font-size: 14px;">Zipcode:</td>
                    <td style="padding: 8px 0; color: #ffffff; font-size: 14px; font-weight: 500;">${data.zipcode}</td>
                  </tr>
                  ` : ''}
                </table>
              </div>
              
              <!-- Configuration -->
              <div style="margin: 30px 0; padding: 20px; background-color: #252837; border-radius: 8px; border: 1px solid #383d51;">
                <h3 style="margin: 0 0 15px; font-size: 18px; font-weight: 600; color: #ffffff;">
                  Configuration
                </h3>
                <table role="presentation" style="width: 100%; border-collapse: collapse;">
                  <tr>
                    <td style="padding: 8px 0; color: #9499ad; font-size: 14px; width: 150px;">Style:</td>
                    <td style="padding: 8px 0; color: #ffffff; font-size: 14px; font-weight: 500;">${styleLabel}</td>
                  </tr>
                  <tr>
                    <td style="padding: 8px 0; color: #9499ad; font-size: 14px;">Infill:</td>
                    <td style="padding: 8px 0; color: #ffffff; font-size: 14px; font-weight: 500;">
                      ${usesPickets ? `${data.materials.picketCount} pickets` : infillLabel}
                    </td>
                  </tr>
                  ${data.picketStyle && data.picketStyle !== 'straight' ? `
                  <tr>
                    <td style="padding: 8px 0; color: #9499ad; font-size: 14px;">Picket Style:</td>
                    <td style="padding: 8px 0; color: #ffffff; font-size: 14px; font-weight: 500;">${data.picketStyle.charAt(0).toUpperCase() + data.picketStyle.slice(1)}</td>
                  </tr>
                  ` : ''}
                  <tr>
                    <td style="padding: 8px 0; color: #9499ad; font-size: 14px;">Total Length:</td>
                    <td style="padding: 8px 0; color: #ffffff; font-size: 14px; font-weight: 500;">${data.materials.topRailFeet.toFixed(1)} ft</td>
                  </tr>
                  ${data.railingEnd && data.railingEnd !== 'none' ? `
                  <tr>
                    <td style="padding: 8px 0; color: #9499ad; font-size: 14px;">Railing Ends:</td>
                    <td style="padding: 8px 0; color: #ffffff; font-size: 14px; font-weight: 500;">
                      ${data.railingEnd === 'straight' ? 'Straight' : data.railingEnd === 'foldDown' ? 'Fold Down' : 'Fold Back'}
                    </td>
                  </tr>
                  ` : ''}
                </table>
              </div>
              
              <!-- Materials -->
              <div style="margin: 30px 0; padding: 20px; background-color: #252837; border-radius: 8px; border: 1px solid #383d51;">
                <h3 style="margin: 0 0 15px; font-size: 18px; font-weight: 600; color: #ffffff;">
                  Materials
                </h3>
                <table role="presentation" style="width: 100%; border-collapse: collapse;">
                  <tr>
                    <td style="padding: 8px 0; color: #9499ad; font-size: 14px;">Top Rail:</td>
                    <td style="padding: 8px 0; color: #ffffff; font-size: 14px; font-weight: 500; text-align: right;">${data.materials.topRailFeet.toFixed(1)} ft</td>
                  </tr>
                  <tr>
                    <td style="padding: 8px 0; color: #9499ad; font-size: 14px;">Stanchions:</td>
                    <td style="padding: 8px 0; color: #ffffff; font-size: 14px; font-weight: 500; text-align: right;">${data.materials.stanchionCount}</td>
                  </tr>
                  ${data.materials.picketCount > 0 ? `
                  <tr>
                    <td style="padding: 8px 0; color: #9499ad; font-size: 14px;">Pickets:</td>
                    <td style="padding: 8px 0; color: #ffffff; font-size: 14px; font-weight: 500; text-align: right;">${data.materials.picketCount}</td>
                  </tr>
                  ` : ''}
                  ${data.materials.cableFeet > 0 ? `
                  <tr>
                    <td style="padding: 8px 0; color: #9499ad; font-size: 14px;">Cable:</td>
                    <td style="padding: 8px 0; color: #ffffff; font-size: 14px; font-weight: 500; text-align: right;">${data.materials.cableFeet.toFixed(1)} ft</td>
                  </tr>
                  ` : ''}
                  ${data.materials.slatFeet > 0 ? `
                  <tr>
                    <td style="padding: 8px 0; color: #9499ad; font-size: 14px;">Horizontal Slats:</td>
                    <td style="padding: 8px 0; color: #ffffff; font-size: 14px; font-weight: 500; text-align: right;">${data.materials.slatFeet.toFixed(1)} ft</td>
                  </tr>
                  ` : ''}
                </table>
              </div>
              
              <!-- Pricing -->
              <div style="margin: 30px 0; padding: 30px; background: linear-gradient(135deg, #252837 0%, #1b1d27 100%); border-radius: 8px; border: 2px solid #383d51;">
                <h3 style="margin: 0 0 20px; font-size: 20px; font-weight: 600; color: #ffffff;">
                  Estimated Pricing
                </h3>
                <table role="presentation" style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                  <tr>
                    <td style="padding: 10px 0; color: #bbbdc9; font-size: 15px;">Materials:</td>
                    <td style="padding: 10px 0; color: #ffffff; font-size: 15px; font-weight: 500; text-align: right;">$${data.price.materials.toFixed(2)}</td>
                  </tr>
                  <tr>
                    <td style="padding: 10px 0; color: #bbbdc9; font-size: 15px;">Labor:</td>
                    <td style="padding: 10px 0; color: #ffffff; font-size: 15px; font-weight: 500; text-align: right;">$${data.price.labor.toFixed(2)}</td>
                  </tr>
                  <tr>
                    <td style="padding: 10px 0; color: #bbbdc9; font-size: 15px;">Install:</td>
                    <td style="padding: 10px 0; color: #ffffff; font-size: 15px; font-weight: 500; text-align: right;">$${data.price.install.toFixed(2)}</td>
                  </tr>
                  <tr style="border-top: 2px solid #383d51;">
                    <td style="padding: 15px 0 0; color: #ffffff; font-size: 24px; font-weight: bold;">Total:</td>
                    <td style="padding: 15px 0 0; color: #ffffff; font-size: 24px; font-weight: bold; text-align: right;">
                      $${data.price.total.toLocaleString(undefined, {maximumFractionDigits: 0})}
                    </td>
                  </tr>
                </table>
                <p style="margin: 20px 0 0; font-size: 12px; line-height: 1.5; color: #727892;">
                  This is a preliminary estimate based on typical conditions. Final pricing may vary with site access, mounting conditions, and design details.
                </p>
              </div>
              
              <!-- Call to Action -->
              <div style="margin: 30px 0; padding: 25px; background-color: #252837; border-radius: 8px; border: 1px solid #383d51; text-align: center;">
                <p style="margin: 0 0 15px; font-size: 16px; color: #ffffff; font-weight: 500;">
                  Ready to get started?
                </p>
                <p style="margin: 0 0 20px; font-size: 14px; line-height: 1.6; color: #bbbdc9;">
                  Contact us to schedule a site visit and finalize your railing project.
                </p>
                <table role="presentation" style="width: 100%; border-collapse: collapse;">
                  <tr>
                    <td style="text-align: center;">
                      <a href="mailto:sales@steadyfnr.com" style="display: inline-block; padding: 12px 24px; background-color: #ffffff; color: #0d0e12; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 14px;">
                        Email Us
                      </a>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding-top: 15px; text-align: center;">
                      <a href="tel:4153473270" style="display: inline-block; padding: 12px 24px; background-color: #252837; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 14px; border: 1px solid #383d51;">
                        Call (415) 347-3270
                      </a>
                    </td>
                  </tr>
                </table>
              </div>
            </td>
          </tr>
          
          <!-- Footer -->
          <tr>
            <td style="padding: 30px; background-color: #0d0e12; text-align: center; border-top: 1px solid #252837;">
              <p style="margin: 0 0 10px; font-size: 14px; color: #727892;">
                <strong style="color: #ffffff;">Steady Fence & Railing</strong>
              </p>
              <p style="margin: 0; font-size: 12px; color: #515870;">
                San Francisco Bay Area | Get a quote in a minute, installation in a week
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `
}

export async function POST(request: NextRequest) {
  // Fail gracefully if the Brevo environment variables are missing
  if (!transporter) {
    console.error('[send-quote-email] Cannot send quote: BREVO_SMTP_USER / BREVO_SMTP_PASS are not set')
    return NextResponse.json(
      {
        error:
          'We could not email your quote right now. Please call (415) 347-3270 or email sales@steadyfnr.com.',
      },
      {status: 503}
    )
  }

  try {
    const data: QuoteEmailData = await request.json()

    // Honeypot: the hidden "website" field is invisible to real users, so any
    // value means a bot. Drop it silently (no email, no Notion, no conversion),
    // but answer 200 so the bot can't tell it was filtered.
    if (typeof data.website === 'string' && data.website.trim()) {
      console.warn('[send-quote-email] honeypot triggered — dropping submission as spam')
      return NextResponse.json({ok: true})
    }

    // Debug logging so we can trace email attempts in server logs
    console.log('[send-quote-email] Incoming request payload (redacted):', {
      hasDiagramImage: !!data.diagramImage,
      diagramImageLength: data.diagramImage?.length ?? 0,
      contact: data.contact,
      name: data.name,
      zipcode: data.zipcode,
      style: data.style,
      infill: data.infill,
      picketStyle: data.picketStyle,
      railingEnd: data.railingEnd,
      totalPrice: data.price?.total,
      sectionsCount: data.sections?.length ?? 0,
    })
    
    // Validate required fields
    if (!data.contact) {
      return NextResponse.json(
        {error: 'Contact information is required'},
        {status: 400}
      )
    }
    
    // Extract email from contact (could be email or phone)
    const emailMatch = data.contact.match(/[\w.-]+@[\w.-]+\.\w+/)
    const recipientEmail = emailMatch ? emailMatch[0] : null
    
    if (!recipientEmail) {
      return NextResponse.json(
        {error: 'Please provide a valid email address'},
        {status: 400}
      )
    }

    console.log('[send-quote-email] Parsed recipient email:', recipientEmail)
    console.log('[send-quote-email] Diagram image present:', !!data.diagramImage)
    
    // Generate HTML email
    const htmlContent = generateEmailHTML(data)
    
    // Generate plain text version
    const textContent = `Your Railing Quote from Steady Fence & Railing

Thank you for requesting a quote! Below are the details of your custom railing configuration.

${data.name ? `Name: ${data.name}` : ''}
${data.contact ? `Contact: ${data.contact}` : ''}
${data.phone ? `Phone: ${data.phone}` : ''}
${data.zipcode ? `Zipcode: ${data.zipcode}` : ''}

Configuration:
Style: ${data.style === 'victorian' ? 'Victorian Top Rail' : 'Rectangle Top Rail'}
Total Length: ${data.materials.topRailFeet.toFixed(1)} ft

Estimated Pricing:
Materials: $${data.price.materials.toFixed(2)}
Labor: $${data.price.labor.toFixed(2)}
Install: $${data.price.install.toFixed(2)}
Total: $${data.price.total.toLocaleString(undefined, {maximumFractionDigits: 0})}

This is a preliminary estimate based on typical conditions. Final pricing may vary with site access, mounting conditions, and design details.

Ready to get started? Contact us to schedule a site visit and finalize your railing project.

Email: sales@steadyfnr.com
Phone: (415) 347-3270

Steady Fence & Railing
San Francisco Bay Area`
    
    // Prepare attachments (inline image)
    const attachments: Array<{
      filename: string
      content: string | Buffer
      cid: string
      contentType: string
      encoding?: string
    }> = []
    
    if (data.diagramImage) {
      attachments.push({
        filename: 'railing-diagram.png',
        content: data.diagramImage,
        cid: 'railing-diagram',
        contentType: 'image/png',
        encoding: 'base64',
      })
    }
    
    // Verify SMTP connection first
    console.log('[send-quote-email] Verifying SMTP connection to Brevo...')
    try {
      await transporter.verify()
      console.log('[send-quote-email] SMTP connection verified successfully')
    } catch (verifyError) {
      console.error('[send-quote-email] SMTP connection verification failed:', verifyError)
      throw new Error(`SMTP connection failed: ${verifyError instanceof Error ? verifyError.message : 'Unknown error'}`)
    }

    // Send email with proper headers for deliverability
    console.log('[send-quote-email] Sending email via nodemailer/Brevo...', {
      to: recipientEmail,
      bcc: 'help@superhotfab.com',
      from: 'sales@steadyfnr.com',
      hasAttachments: attachments.length > 0,
      attachmentNames: attachments.map((a) => a.filename),
      attachmentSizes: attachments.map((a) => typeof a.content === 'string' ? a.content.length : 'Buffer'),
    })

    const mailOptions = {
      from: '"Steady Fence & Railing" <sales@steadyfnr.com>',
      to: recipientEmail,
      bcc: 'help@superhotfab.com', // BCC all quote emails to this address
      replyTo: 'sales@steadyfnr.com',
      subject: `Your Railing Quote - $${data.price.total.toLocaleString(undefined, {maximumFractionDigits: 0})}`,
      html: htmlContent,
      text: textContent,
      attachments,
      headers: {
        'X-Priority': '1', // High priority (1 = highest)
        'X-MSMail-Priority': 'High',
        'Importance': 'high',
        'X-Mailer': 'Steady Fence & Railing Quote System',
        'X-Auto-Response-Suppress': 'All',
        'Message-ID': `<quote-${Date.now()}-${Math.random().toString(36).substring(7)}@steadyfnr.com>`,
      },
      priority: 'high' as const,
      date: new Date(),
    }

    let info
    try {
      info = await transporter.sendMail(mailOptions)
    } catch (sendError) {
      console.error('[send-quote-email] sendMail threw an error:', sendError)
      throw sendError
    }
    
    console.log('[send-quote-email] Email send completed:', {
      messageId: info.messageId,
      accepted: info.accepted,
      rejected: info.rejected,
      response: info.response,
      pending: info.pending,
      envelope: info.envelope,
    })

    // Check if email was actually accepted
    if (info.rejected && info.rejected.length > 0) {
      console.error('[send-quote-email] Email was rejected:', info.rejected)
      return NextResponse.json(
        {
          success: false,
          error: 'Email rejected by server',
          rejected: info.rejected,
          messageId: info.messageId,
        },
        {status: 400}
      )
    }

    if (!info.accepted || info.accepted.length === 0) {
      console.error('[send-quote-email] Email was not accepted by server')
      return NextResponse.json(
        {
          success: false,
          error: 'Email was not accepted by SMTP server',
          messageId: info.messageId,
          accepted: info.accepted,
        },
        {status: 500}
      )
    }
    
    console.log('[send-quote-email] Email successfully sent and accepted:', {
      messageId: info.messageId,
      acceptedRecipients: info.accepted,
    })

    const money = (n: number) => `$${n.toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2})}`
    // Readable labels — the funneled Infill column loses the specific variant
    // (twisted vs ornamental, round vs square), so we keep it in Notes.
    const INFILL_LABELS: Record<string, string> = {
      none: 'No pickets / infill',
      pickets: 'Vertical pickets',
      twistedPickets: 'Twisted pickets',
      ornamentalPickets: 'Extra ornamental pickets',
      cable: 'Cable rail',
      slats: 'Horizontal slats',
    }
    const RAILING_END_LABELS: Record<string, string> = {foldDown: 'Fold down', foldBack: 'Fold back'}

    // Funnel style + infill + picket sub-option into one of the "Infill" column's
    // existing tags (Cable Rail / No Infill / Slat / Picket / Custom).
    const infillColumnTag = (() => {
      switch (data.infill) {
        case 'cable':
          return 'Cable Rail'
        case 'none':
          return 'No Infill'
        case 'slats':
          return 'Slat'
        case 'twistedPickets':
        case 'ornamentalPickets':
          return 'Custom'
        case 'pickets':
          return data.style === 'rectangle' && (data.picketStyle === 'round' || data.picketStyle === 'square')
            ? 'Custom'
            : 'Picket'
        default:
          return undefined
      }
    })()

    // Columns: Rail type (top-rail style), Infill, Application (stairs if any
    // angled section, else deck), Length (ft), Estimate.
    const railTypeTag = data.style === 'victorian' ? 'Victorian' : 'Rectangular'
    const hasAngledSection = (data.sections || []).some((s) => s.type === 'angled')
    const applicationTag = hasAngledSection ? 'Stairs' : 'Deck'
    const lengthFeet = Math.round(data.materials.topRailFeet * 10) / 10

    const isRectPicket = data.style === 'rectangle' && data.infill === 'pickets'
    const infillDetail =
      isRectPicket && data.picketStyle
        ? `${INFILL_LABELS[data.infill] || data.infill} (${data.picketStyle})`
        : INFILL_LABELS[data.infill] || data.infill
    const railingEndLabel = data.railingEnd ? RAILING_END_LABELS[data.railingEnd] : undefined

    // Notes keeps the finer detail that has no column of its own.
    const notesLines: Array<string | false | undefined> = [
      `Infill detail: ${infillDetail}`,
      railingEndLabel && `Railing end: ${railingEndLabel}`,
      data.materials.stanchionCount > 0 && `Posts: ${data.materials.stanchionCount}`,
      data.materials.picketCount > 0 && `Pickets: ${data.materials.picketCount}`,
      data.materials.cableFeet > 0 && `Cable: ${data.materials.cableFeet.toFixed(1)} ft`,
      data.materials.slatFeet > 0 && `Slats: ${data.materials.slatFeet.toFixed(1)} ft`,
      `Materials: ${money(data.price.materials)}`,
      `Labor: ${money(data.price.labor)}`,
      `Install: ${money(data.price.install)}`,
    ]

    const notionResult = await createWebsiteLead({
      name: data.name,
      email: recipientEmail,
      phone: data.phone,
      zip: data.zipcode,
      form: 'Quote (form)',
      railType: [railTypeTag],
      infill: infillColumnTag ? [infillColumnTag] : undefined,
      application: [applicationTag],
      lengthFeet,
      estimateTotal: data.price.total,
      notes: notesLines.filter(Boolean).join('\n'),
      gclid: data.gclid,
      gbraid: data.gbraid,
      wbraid: data.wbraid,
      fbclid: data.fbclid,
      utm: data.utm,
      firstTouch: data.firstTouch,
      lastTouch: data.lastTouch,
      ip: clientIpFrom(request.headers),
      userAgent: request.headers.get('user-agent') || undefined,
    })
    if (!notionResult.ok) {
      console.error('[send-quote-email] Notion write failed:', notionResult.error)
    }

    // Server-side Meta Lead (dedupes with the browser pixel via metaEventId).
    // Production host only; no-ops without META_CAPI_TOKEN.
    const host = request.headers.get('host') || ''
    if (host === 'steadyfnr.com' || host === 'www.steadyfnr.com') {
      await sendMetaLead({
        eventId: data.metaEventId,
        email: recipientEmail,
        phone: data.phone,
        fbclid: data.fbclid,
        fbc: request.cookies.get('_fbc')?.value,
        fbp: request.cookies.get('_fbp')?.value,
        ip: clientIpFrom(request.headers),
        userAgent: request.headers.get('user-agent') || undefined,
        sourceUrl: request.headers.get('referer') || undefined,
      })
    }

    return NextResponse.json({
      success: true,
      messageId: info.messageId,
    })
  } catch (error) {
    console.error('[send-quote-email] Error sending email:', error)
    return NextResponse.json(
      {
        error: 'Failed to send email',
      },
      {status: 500}
    )
  }
}
