import { NextRequest, NextResponse } from 'next/server'
import { refreshUpcomingCalendar } from '@/lib/services/meetings'

/**
 * Refreshes the stored race calendar (meetings + sessions) from OpenF1.
 *
 * Meant to run daily from cron (Authorization: Bearer CRON_SECRET). Only race
 * weekends that aren't over yet are written; manual edits to those are
 * overwritten. Races OpenF1 cancelled or dropped are reported as `stale` and
 * have to be removed by hand.
 */

export const maxDuration = 60

export async function GET(request: NextRequest) {
  const authHeader = request.headers.get('authorization')
  const expected = `Bearer ${process.env.CRON_SECRET}`
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    return NextResponse.json({ ok: true, seasons: await refreshUpcomingCalendar() })
  } catch (error) {
    console.error('[cron/sync-calendar]', error)
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    )
  }
}
