import {NextRequest, NextResponse} from 'next/server'
import {extractJwt, handleCallEvent, verifyDialpadJwt, type DialpadCallEvent} from '@/lib/dialpadCall'

export const runtime = 'nodejs'

/**
 * Dialpad call-event webhook → Notion leads (see lib/dialpadCall.ts).
 *
 * Dialpad signs each event as an HS256 JWT with the secret we registered with
 * the webhook (DIALPAD_WEBHOOK_SECRET). Anything not signed with it is rejected
 * and nothing is written. DIALPAD_WEBHOOK_DRY_RUN=1 reads Notion but writes
 * nothing (the log line says what would have happened).
 *
 * Production hosts only, so previews don't write rows. Answers 200 once the
 * event is handled, or ignored, so Dialpad doesn't retry it. A Notion error
 * answers 500 so Dialpad can retry; the morning sweep is the backstop either way.
 */
export async function POST(request: NextRequest) {
  const host = request.headers.get('host') || ''
  const local = process.env.NODE_ENV !== 'production' && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)
  if (host !== 'steadyfnr.com' && host !== 'www.steadyfnr.com' && !local) {
    return NextResponse.json({ok: true, skipped: 'non-production host'})
  }

  const secret = process.env.DIALPAD_WEBHOOK_SECRET?.trim()
  if (!secret) {
    console.error('dialpad-webhook: DIALPAD_WEBHOOK_SECRET is not set; event dropped')
    return NextResponse.json({ok: false, error: 'not configured'}, {status: 503})
  }

  const body = await request.text()
  const token = extractJwt(body)
  const payload = token ? verifyDialpadJwt(token, secret) : null
  if (!payload) {
    // Log the shape only (never the body), to diagnose a format mismatch.
    console.error('dialpad-webhook: unsigned or bad signature', {
      contentType: request.headers.get('content-type'),
      length: body.length,
      looksLikeJwt: Boolean(token),
      startsWith: body.trim().slice(0, 1),
    })
    return NextResponse.json({ok: false, error: 'bad signature'}, {status: 401})
  }

  const dryRun = process.env.DIALPAD_WEBHOOK_DRY_RUN === '1'
  try {
    if (payload.state === 'recap_summary') {
      // The recap payload shape isn't documented: log its shape (keys and types only, no content).
      const recap = payload.recap_summary
      console.log('dialpad-webhook: recap shape', {
        keys: Object.keys(payload).sort(),
        recapType: Array.isArray(recap) ? `array(${recap.length})` : typeof recap,
        recapItemKeys: Array.isArray(recap) && recap[0] && typeof recap[0] === 'object' ? Object.keys(recap[0]) : undefined,
      })
    }
    const result = await handleCallEvent(payload as DialpadCallEvent, {dryRun})
    console.log('dialpad-webhook:', JSON.stringify({state: payload.state, ...result}))
    return NextResponse.json({ok: true, action: result.action})
  } catch (err) {
    console.error('dialpad-webhook: failed to write to Notion:', err instanceof Error ? err.message : String(err))
    return NextResponse.json({ok: false, error: 'notion error'}, {status: 500})
  }
}
