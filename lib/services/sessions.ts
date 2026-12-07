import { createClient } from '@/lib/supabase/server'
import { getAdminClientIfAvailable } from '@/lib/supabase/admin'
import { openf1Fetch } from '@/lib/services/openf1'
import type { Session } from '@/lib/types'

// -----------------------------------------------------------------------------
// Constants
// -----------------------------------------------------------------------------

const OPENF1_FETCH_OPTIONS = { next: { revalidate: 60 } } as const

const RACE_OR_SPRINT_NAMES = ['Race', 'Sprint'] as const
const RELEVANT_SESSION_NAMES = ['Race', 'Sprint', 'Qualifying', 'Sprint Qualifying'] as const

// -----------------------------------------------------------------------------
// Public API: read sessions
// -----------------------------------------------------------------------------

export async function getSessionsForMeeting(meetingKey: number): Promise<Session[]> {
  const supabase = await createClient()
  const { data: sessions, error } = await supabase
    .from('sessions')
    .select('*')
    .eq('meeting_key', meetingKey)
    .in('session_name', [...RELEVANT_SESSION_NAMES])
    .order('date_start', { ascending: true })

  if (error) {
    console.error('Error fetching sessions:', error)
    return []
  }
  return sessions ?? []
}

export async function getQualifyingForMeeting(meetingKey: number): Promise<Session[]> {
  const supabase = await createClient()
  const { data: sessions, error } = await supabase
    .from('sessions')
    .select('*')
    .eq('meeting_key', meetingKey)
    .in('session_name', ['Qualifying', 'Sprint Qualifying'])
    .order('date_start', { ascending: true })

  if (error) {
    console.error('Error fetching qualifying sessions:', error)
    return []
  }
  return sessions ?? []
}

/**
 * The qualifying session that determines the starting grid for the given
 * race/sprint session (Sprint Qualifying for a Sprint, Qualifying otherwise).
 */
export async function getQualifyingSessionForEvent(
  session: Session,
  meetingKey: number
): Promise<Session | null> {
  const qualifyingName = session.session_name === 'Sprint' ? 'Sprint Qualifying' : 'Qualifying'
  const sessions = await getQualifyingForMeeting(meetingKey)
  return sessions.find((s) => s.session_name === qualifyingName) ?? null
}

// -----------------------------------------------------------------------------
// Helpers for getNextEvent (used by meetings.ts)
// -----------------------------------------------------------------------------

export async function ensureSessionsSyncedForMeeting(
  supabase: Awaited<ReturnType<typeof createClient>>,
  meetingKey: number
): Promise<void> {
  const { data: existing } = await supabase
    .from('sessions')
    .select('session_key')
    .eq('meeting_key', meetingKey)
    .in('session_name', [...RACE_OR_SPRINT_NAMES])
    .limit(1)

  if (!existing?.length) {
    console.log(`No sessions found for meeting ${meetingKey}, syncing...`)
    await syncSessionsForMeeting(supabase, meetingKey)
  }
}

export async function getNextRaceOrSprintForMeeting(
  supabase: Awaited<ReturnType<typeof createClient>>,
  meetingKey: number,
  now: string
): Promise<Session | null> {
  const { data, error } = await supabase
    .from('sessions')
    .select('*')
    .eq('meeting_key', meetingKey)
    .in('session_name', [...RACE_OR_SPRINT_NAMES])
    .gte('date_start', now)
    .order('date_start', { ascending: true })
    .limit(1)
    .maybeSingle()

  if (error) {
    console.error('Error fetching next session:', error)
    return null
  }
  return data ?? null
}

export async function getLatestStartedRaceOrSprintForMeeting(
  supabase: Awaited<ReturnType<typeof createClient>>,
  meetingKey: number,
  now: string
): Promise<Session | null> {
  const { data, error } = await supabase
    .from('sessions')
    .select('*')
    .eq('meeting_key', meetingKey)
    .in('session_name', [...RACE_OR_SPRINT_NAMES])
    .lte('date_start', now)
    .order('date_start', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error) return null
  return data ?? null
}

/**
 * Get the most recent finished Race or Sprint session for a meeting.
 */
export async function getLastRaceOrSprintForMeeting(
  supabase: Awaited<ReturnType<typeof createClient>>,
  meetingKey: number,
  now: string
): Promise<Session | null> {
  const { data, error } = await supabase
    .from('sessions')
    .select('*')
    .eq('meeting_key', meetingKey)
    .in('session_name', [...RACE_OR_SPRINT_NAMES])
    .lt('date_end', now)
    .order('date_end', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error) return null
  return data ?? null
}

// -----------------------------------------------------------------------------
// Sync: OpenF1 API → DB
// -----------------------------------------------------------------------------

/** OpenF1 sessions → `sessions` rows: only the relevant, non-cancelled ones. */
export function toSessionRows(apiSessions: Record<string, unknown>[]) {
  return apiSessions
    .filter(
      (s) =>
        s.is_cancelled !== true &&
        RELEVANT_SESSION_NAMES.includes(s.session_name as (typeof RELEVANT_SESSION_NAMES)[number])
    )
    .map((s) => ({
      session_key: s.session_key as number,
      session_type: s.session_type,
      session_name: s.session_name,
      date_start: s.date_start,
      date_end: s.date_end,
      meeting_key: s.meeting_key as number,
      circuit_key: s.circuit_key,
      circuit_short_name: s.circuit_short_name,
      country_key: s.country_key,
      country_code: s.country_code,
      country_name: s.country_name,
      location: s.location,
      gmt_offset: s.gmt_offset,
      year: s.year,
    }))
}

export async function syncSessionsForMeeting(
  supabase: Awaited<ReturnType<typeof createClient>>,
  meetingKey: number
): Promise<void> {
  const res = await openf1Fetch(`/sessions?meeting_key=${meetingKey}`, OPENF1_FETCH_OPTIONS)
  if (!res.ok) {
    // OpenF1 answers 404 for "no results": nothing published yet.
    if (res.status === 404) {
      console.log(`No sessions published yet for meeting ${meetingKey}`)
      return
    }
    if (res.status === 401) {
      console.warn(
        `Skipping sessions sync for meeting ${meetingKey}: OpenF1 is temporarily unavailable during a live session`
      )
      return
    }
    throw new Error(`Sessions API request failed: ${res.statusText}`)
  }

  const rows = toSessionRows(await res.json())
  if (!rows.length) {
    console.log(`No race/sprint/qualifying sessions found for meeting ${meetingKey}`)
    return
  }

  // Any visitor's page view can trigger this sync, so don't depend on their RLS rights.
  const writer = getAdminClientIfAvailable() ?? supabase
  const { error } = await writer.from('sessions').upsert(rows, {
    onConflict: 'session_key',
    ignoreDuplicates: false,
  })
  if (error) throw error
  console.log(`✓ Synced ${rows.length} sessions for meeting ${meetingKey}`)
}
