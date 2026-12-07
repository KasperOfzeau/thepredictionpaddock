import fs from 'fs'
import path from 'path'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, getAdminClientIfAvailable } from '@/lib/supabase/admin'
import type { Meeting, NextEvent, PredictionAvailability, Session } from '@/lib/types'
import {
  ensureSessionsSyncedForMeeting,
  getLatestStartedRaceOrSprintForMeeting,
  getLastRaceOrSprintForMeeting,
  getNextRaceOrSprintForMeeting,
  syncSessionsForMeeting,
  toSessionRows,
} from '@/lib/services/sessions'
import { getDriverRosterForUpcomingMeeting } from '@/lib/services/predictions.server'
import { openf1Fetch } from '@/lib/services/openf1'

// -----------------------------------------------------------------------------
// Constants
// -----------------------------------------------------------------------------

const OPENF1_FETCH_OPTIONS = { next: { revalidate: 60 } } as const

// After a sync that found no calendar for a year, wait this long before asking
// OpenF1 again. Next's fetch cache doesn't store 404s, so without this every
// page view in the off-season would hit OpenF1.
const EMPTY_SYNC_RETRY_MS = 60_000
const lastEmptySyncAtByYear = new Map<number, number>()

// OpenF1 derives `circuit_image` from the Grand Prix's usual venue rather than
// its actual circuit_key, so a race relocated to a different circuit (e.g. the
// 2026 Bahrain GP moved to Kuala Lumpur, circuit_key 12) still gets served the
// original venue's track icon. Add a manually-sourced outline to
// public/images/circuit-outlines/ and map its circuit_key here to override it.
const CIRCUIT_IMAGE_OVERRIDES: Record<number, string> = {
  12: '/images/circuit-outlines/malaysia.png',
}

// Local circuit images are served from a stable URL (no content hash), so
// Next's image optimizer would otherwise keep serving a stale cached render
// after the underlying file is replaced. Bust it with the file's own mtime.
function withFreshLocalImage(circuitImage: string | null): string | null {
  if (!circuitImage || !circuitImage.startsWith('/')) return circuitImage
  const relativePath = circuitImage.split('?')[0]
  try {
    const mtime = fs.statSync(path.join(process.cwd(), 'public', relativePath)).mtimeMs
    return `${relativePath}?v=${mtime}`
  } catch {
    return relativePath
  }
}

function resolveCircuitImage(circuitKey: number, circuitImage: string | null | undefined): string | null {
  return withFreshLocalImage(CIRCUIT_IMAGE_OVERRIDES[circuitKey] ?? circuitImage ?? null)
}

// -----------------------------------------------------------------------------
// Next event & meetings (public API)
// -----------------------------------------------------------------------------

/**
 * Get the next race/sprint event from the Open F1 API only (no DB).
 * Use this when the user is not logged in to avoid RLS on meetings/sessions.
 * Picks the globally next Race or Sprint by date_start (so Sprint is shown before the main Race on sprint weekends).
 */
export async function getNextEventFromApi(): Promise<NextEvent | null> {
  const currentYear = new Date().getFullYear()
  const now = new Date().toISOString()

  const [meetingsRes, sessionsRes] = await Promise.all([
    openf1Fetch(`/meetings?year=${currentYear}`, OPENF1_FETCH_OPTIONS),
    openf1Fetch(`/sessions?year=${currentYear}`, OPENF1_FETCH_OPTIONS),
  ])
  if (!meetingsRes.ok || !sessionsRes.ok) return null

  const apiMeetings = await meetingsRes.json()
  const grandPrix = apiMeetings.filter((m: { meeting_name: string }) =>
    m.meeting_name.includes('Grand Prix')
  )
  const allSessions = await sessionsRes.json()

  // Globally next Race or Sprint by date_start (Sprint before Race on sprint weekends)
  const upcomingRaceOrSprint = allSessions
    .filter(
      (s: { session_name: string }) =>
        s.session_name === 'Race' || s.session_name === 'Sprint'
    )
    .filter((s: { date_start: string }) => s.date_start >= now)
    .sort((a: { date_start: string }, b: { date_start: string }) =>
      a.date_start.localeCompare(b.date_start)
    )[0]
  if (!upcomingRaceOrSprint) return null

  const nextMeetingApi = grandPrix.find(
    (m: { meeting_key: number }) => m.meeting_key === upcomingRaceOrSprint.meeting_key
  )
  if (!nextMeetingApi) return null

  const meeting: Meeting = {
    id: `api-${nextMeetingApi.meeting_key}`,
    meeting_key: nextMeetingApi.meeting_key,
    meeting_name: nextMeetingApi.meeting_name,
    meeting_official_name: nextMeetingApi.meeting_official_name ?? nextMeetingApi.meeting_name,
    location: nextMeetingApi.location,
    country_key: nextMeetingApi.country_key,
    country_code: nextMeetingApi.country_code,
    country_name: nextMeetingApi.country_name,
    country_flag: nextMeetingApi.country_flag ?? null,
    circuit_key: nextMeetingApi.circuit_key,
    circuit_short_name: nextMeetingApi.circuit_short_name,
    circuit_type: nextMeetingApi.circuit_type,
    circuit_image: resolveCircuitImage(nextMeetingApi.circuit_key, nextMeetingApi.circuit_image),
    gmt_offset: nextMeetingApi.gmt_offset,
    date_start: nextMeetingApi.date_start,
    date_end: nextMeetingApi.date_end,
    year: nextMeetingApi.year,
    created_at: '',
    updated_at: '',
  }
  const session: Session = {
    id: `api-${upcomingRaceOrSprint.session_key}`,
    session_key: upcomingRaceOrSprint.session_key,
    session_type: upcomingRaceOrSprint.session_type,
    session_name: upcomingRaceOrSprint.session_name,
    date_start: upcomingRaceOrSprint.date_start,
    date_end: upcomingRaceOrSprint.date_end,
    meeting_key: upcomingRaceOrSprint.meeting_key,
    circuit_key: upcomingRaceOrSprint.circuit_key,
    circuit_short_name: upcomingRaceOrSprint.circuit_short_name,
    country_key: upcomingRaceOrSprint.country_key,
    country_code: upcomingRaceOrSprint.country_code,
    country_name: upcomingRaceOrSprint.country_name,
    location: upcomingRaceOrSprint.location,
    gmt_offset: upcomingRaceOrSprint.gmt_offset,
    year: upcomingRaceOrSprint.year,
    created_at: '',
    updated_at: '',
  }
  return { session, meeting }
}

type ApiMeeting = {
  meeting_key: number
  meeting_name: string
  meeting_official_name?: string
  location: string
  country_key: number
  country_code: string
  country_name: string
  country_flag?: string | null
  circuit_key: number
  circuit_short_name: string
  circuit_type: string
  circuit_image?: string | null
  gmt_offset: string
  date_start: string
  date_end?: string
  year: number
}

/**
 * Get the last finished race/sprint event from the Open F1 API only (no DB).
 * Use this when the user is not logged in to avoid RLS on meetings/sessions.
 * Fetches current + previous year, then picks the single most recent finished
 * Race or Sprint session across all started meetings.
 */
export async function getLastEventFromApi(): Promise<NextEvent | null> {
  const currentYear = new Date().getFullYear()
  const now = new Date().toISOString()

  const [resCurrent, resPrevious] = await Promise.all([
    openf1Fetch(`/meetings?year=${currentYear}`, OPENF1_FETCH_OPTIONS),
    openf1Fetch(`/meetings?year=${currentYear - 1}`, OPENF1_FETCH_OPTIONS),
  ])

  const parseMeetings = async (res: Response): Promise<ApiMeeting[]> => {
    if (!res.ok) return []
    const data = await res.json()
    if (!Array.isArray(data)) return []
    return data.filter((m: ApiMeeting) => m.meeting_name?.includes('Grand Prix'))
  }

  const [currentMeetings, previousMeetings] = await Promise.all([
    parseMeetings(resCurrent),
    parseMeetings(resPrevious),
  ])

  const startedMeetings = [...currentMeetings, ...previousMeetings].filter((m) =>
    Boolean(m.date_start && m.date_start < now)
  )

  const sortedMeetings = startedMeetings.sort((a, b) =>
    (b.date_start ?? '').localeCompare(a.date_start ?? '')
  )

  for (const meetingApi of sortedMeetings) {
    const sessionsRes = await openf1Fetch(
      `/sessions?meeting_key=${meetingApi.meeting_key}`,
      OPENF1_FETCH_OPTIONS
    )
    if (!sessionsRes.ok) continue

    const sessions = await sessionsRes.json()
    if (!Array.isArray(sessions)) continue

    const raceOrSprint = sessions
      .filter(
        (s: { session_name: string }) =>
          s.session_name === 'Race' || s.session_name === 'Sprint'
      )
      .filter((s: { date_end?: string; date_start?: string }) => {
        const end = s.date_end ?? s.date_start
        return end && end < now
      })
      .sort((a: { date_end?: string; date_start?: string }, b: { date_end?: string; date_start?: string }) => {
        const endA = a.date_end ?? a.date_start ?? ''
        const endB = b.date_end ?? b.date_start ?? ''
        return endB.localeCompare(endA)
      })

    const lastSessionApi = raceOrSprint[0]
    if (!lastSessionApi) continue

    const meeting: Meeting = {
      id: `api-${meetingApi.meeting_key}`,
      meeting_key: meetingApi.meeting_key,
      meeting_name: meetingApi.meeting_name,
      meeting_official_name: meetingApi.meeting_official_name ?? meetingApi.meeting_name,
      location: meetingApi.location,
      country_key: meetingApi.country_key,
      country_code: meetingApi.country_code,
      country_name: meetingApi.country_name,
      country_flag: meetingApi.country_flag ?? null,
      circuit_key: meetingApi.circuit_key,
      circuit_short_name: meetingApi.circuit_short_name,
      circuit_type: meetingApi.circuit_type,
      circuit_image: resolveCircuitImage(meetingApi.circuit_key, meetingApi.circuit_image),
      gmt_offset: meetingApi.gmt_offset,
      date_start: meetingApi.date_start,
      date_end: meetingApi.date_end ?? meetingApi.date_start,
      year: meetingApi.year,
      created_at: '',
      updated_at: '',
    }
    const session: Session = {
      id: `api-${lastSessionApi.session_key}`,
      session_key: lastSessionApi.session_key,
      session_type: lastSessionApi.session_type,
      session_name: lastSessionApi.session_name,
      date_start: lastSessionApi.date_start,
      date_end: lastSessionApi.date_end ?? lastSessionApi.date_start,
      meeting_key: lastSessionApi.meeting_key,
      circuit_key: lastSessionApi.circuit_key,
      circuit_short_name: lastSessionApi.circuit_short_name,
      country_key: lastSessionApi.country_key,
      country_code: lastSessionApi.country_code,
      country_name: lastSessionApi.country_name,
      location: lastSessionApi.location,
      gmt_offset: lastSessionApi.gmt_offset,
      year: lastSessionApi.year,
      created_at: '',
      updated_at: '',
    }
    return { session, meeting }
  }

  return null
}

export async function getNextEvent(): Promise<NextEvent | null> {
  const supabase = await createClient()
  return getNextEventWithClient(supabase)
}

export async function getNextEventForPublic(): Promise<NextEvent | null> {
  const supabase = createAdminClient()
  return getNextEventWithClient(supabase)
}

export async function getLatestStartedEventForPublic(before?: string): Promise<NextEvent | null> {
  const supabase = createAdminClient()
  return getLatestStartedEventWithClient(supabase, before)
}

/**
 * Get the last finished race or sprint event (for "previous race" card).
 * Looks in current year first, then previous year (e.g. at start of new season).
 */
export async function getLastEvent(before?: string): Promise<NextEvent | null> {
  const supabase = await createClient()
  return getLastEventWithClient(supabase, before)
}

/**
 * Get the last finished race/sprint from the database using admin client.
 * Use on the public home page so it works for everyone (no RLS, no dependency on external API).
 */
export async function getLastEventForPublic(before?: string): Promise<NextEvent | null> {
  const supabase = createAdminClient()
  return getLastEventWithClient(supabase, before)
}

async function getNextEventWithClient(
  supabase: Awaited<ReturnType<typeof createClient>>
): Promise<NextEvent | null> {
  const currentYear = new Date().getFullYear()
  const now = new Date().toISOString()

  const nextEventThisYear = await findNextEventInYear(supabase, currentYear, now)
  if (nextEventThisYear) return nextEventThisYear

  // Season is over: move on to next year's calendar (fetched and stored on first
  // use). It may not be published yet, and must never break the page.
  try {
    return await findNextEventInYear(supabase, currentYear + 1, now)
  } catch (error) {
    console.error(`Looking up the next event in ${currentYear + 1} failed:`, error)
    return null
  }
}

async function findNextEventInYear(
  supabase: Awaited<ReturnType<typeof createClient>>,
  year: number,
  now: string
): Promise<NextEvent | null> {
  const hasMeetings = await ensureMeetingsSynced(supabase, year)
  if (!hasMeetings) return null

  const upcomingMeetings = await getUpcomingMeetings(supabase, year, now)
  for (const meeting of upcomingMeetings) {
    await ensureSessionsSyncedForMeeting(supabase, meeting.meeting_key)

    const nextSession = await getNextRaceOrSprintForMeeting(
      supabase,
      meeting.meeting_key,
      now
    )
    if (nextSession) {
      return { session: nextSession, meeting }
    }
  }

  return null
}

async function getLastEventWithClient(
  supabase: Awaited<ReturnType<typeof createClient>>,
  before = new Date().toISOString()
): Promise<NextEvent | null> {
  const currentYear = new Date(before).getFullYear()

  await ensureMeetingsSynced(supabase, currentYear)

  const currentYearMeetings = await getStartedMeetings(supabase, currentYear, before)
  for (const meeting of currentYearMeetings) {
    await ensureSessionsSyncedForMeeting(supabase, meeting.meeting_key)

    const lastSession = await getLastRaceOrSprintForMeeting(
      supabase,
      meeting.meeting_key,
      before
    )
    if (lastSession) {
      return { session: lastSession, meeting }
    }
  }

  const previousYear = currentYear - 1
  await ensureMeetingsSynced(supabase, previousYear)

  const previousYearMeetings = await getStartedMeetings(supabase, previousYear, before)
  for (const meeting of previousYearMeetings) {
    await ensureSessionsSyncedForMeeting(supabase, meeting.meeting_key)

    const lastSession = await getLastRaceOrSprintForMeeting(
      supabase,
      meeting.meeting_key,
      before
    )
    if (lastSession) {
      return { session: lastSession, meeting }
    }
  }

  return null
}

async function getLatestStartedEventWithClient(
  supabase: Awaited<ReturnType<typeof createClient>>,
  before = new Date().toISOString()
): Promise<NextEvent | null> {
  const currentYear = new Date(before).getFullYear()

  await ensureMeetingsSynced(supabase, currentYear)

  const currentYearMeetings = await getStartedMeetings(supabase, currentYear, before)
  for (const meeting of currentYearMeetings) {
    await ensureSessionsSyncedForMeeting(supabase, meeting.meeting_key)

    const latestSession = await getLatestStartedRaceOrSprintForMeeting(
      supabase,
      meeting.meeting_key,
      before
    )
    if (latestSession) {
      return { session: latestSession, meeting }
    }
  }

  const previousYear = currentYear - 1
  await ensureMeetingsSynced(supabase, previousYear)

  const previousYearMeetings = await getStartedMeetings(supabase, previousYear, before)
  for (const meeting of previousYearMeetings) {
    await ensureSessionsSyncedForMeeting(supabase, meeting.meeting_key)

    const latestSession = await getLatestStartedRaceOrSprintForMeeting(
      supabase,
      meeting.meeting_key,
      before
    )
    if (latestSession) {
      return { session: latestSession, meeting }
    }
  }

  return null
}

export async function getAllMeetings(year: number): Promise<Meeting[]> {
  const supabase = await createClient()
  const { data: meetings, error } = await supabase
    .from('meetings')
    .select('*')
    .eq('year', year)
    .order('date_start', { ascending: true })

  if (error) {
    console.error('Error fetching meetings:', error)
    return []
  }
  return meetings ?? []
}

/**
 * Returns true if the first race weekend of the given year has not started yet.
 * Used to show the season predictions block on the dashboard.
 */
export async function isBeforeFirstRaceWeekend(year?: number): Promise<boolean> {
  const supabase = await createClient()
  return isBeforeFirstRaceWeekendWithClient(supabase, year)
}

/**
 * Same as {@link isBeforeFirstRaceWeekend} but uses the admin client so it can
 * be invoked from `unstable_cache` (which has no access to cookies/RLS).
 * Result is identical for every visitor; safe to cache globally.
 */
export async function isBeforeFirstRaceWeekendForPublic(year?: number): Promise<boolean> {
  const supabase = createAdminClient()
  return isBeforeFirstRaceWeekendWithClient(supabase, year)
}

async function isBeforeFirstRaceWeekendWithClient(
  supabase: Awaited<ReturnType<typeof createClient>>,
  year?: number
): Promise<boolean> {
  const currentYear = year ?? new Date().getFullYear()
  const now = new Date()

  await ensureMeetingsSynced(supabase, currentYear)

  const { data: firstMeeting } = await supabase
    .from('meetings')
    .select('date_start')
    .eq('year', currentYear)
    .order('date_start', { ascending: true })
    .limit(1)
    .single()

  if (!firstMeeting?.date_start) return false
  return new Date(firstMeeting.date_start) > now
}

// -----------------------------------------------------------------------------
// Prediction availability (public API; server-only)
// -----------------------------------------------------------------------------

/**
 * Check if a prediction can be made for this race/sprint.
 * Requires: session in the future, and a driver roster is available (this
 * weekend's own data, or the most recent meeting's as a fallback before this
 * weekend's data exists, as long as that meeting is from the same season).
 */
export async function canMakePrediction(
  session: Session,
  meetingKey: number
): Promise<PredictionAvailability> {
  return canMakePredictionImpl(session, meetingKey)
}

/**
 * Same as {@link canMakePrediction}. The result depends only on the session
 * and upstream OpenF1 driver data – it is identical for every visitor and
 * therefore safe to cache globally (e.g. via `unstable_cache`).
 */
export async function canMakePredictionForPublic(
  session: Session,
  meetingKey: number
): Promise<PredictionAvailability> {
  return canMakePredictionImpl(session, meetingKey)
}

async function canMakePredictionImpl(
  session: Session,
  meetingKey: number
): Promise<PredictionAvailability> {
  const now = new Date()
  const raceStart = new Date(session.date_start)

  if (raceStart <= now) {
    return { canPredict: false, reason: 'Race has started' }
  }

  const drivers = await getDriverRosterForUpcomingMeeting(meetingKey, session.year)
  if (drivers.length > 0) return { canPredict: true }

  // Testing is over by March, so from then on a missing roster is an OpenF1 problem.
  const isPreSeason = now.getTime() < Date.UTC(session.year, 2, 1)
  return {
    canPredict: false,
    reason: isPreSeason
      ? `${session.year} predictions open during pre-season testing`
      : 'Predictions are temporarily unavailable',
  }
}

// -----------------------------------------------------------------------------
// Sync: OpenF1 API → Supabase (public helper for setup/testing)
// -----------------------------------------------------------------------------

/**
 * Sync all meetings and sessions for a year. Use only for setup/testing.
 */
export async function syncAllMeetingsAndSessions(year: number): Promise<void> {
  const supabase = await createClient()
  await syncAllMeetings(supabase, year)

  const { data: meetings } = await supabase
    .from('meetings')
    .select('meeting_key')
    .eq('year', year)

  if (!meetings?.length) {
    console.log('No meetings to sync sessions for')
    return
  }

  for (const meeting of meetings) {
    await syncSessionsForMeeting(supabase, meeting.meeting_key)
  }
  console.log(`✓ Complete sync finished for ${year}`)
}

// -----------------------------------------------------------------------------
// Internal helpers (next event flow)
// -----------------------------------------------------------------------------

async function ensureMeetingsSynced(
  supabase: Awaited<ReturnType<typeof createClient>>,
  year: number
): Promise<boolean> {
  const { data: existing } = await supabase
    .from('meetings')
    .select('meeting_key')
    .eq('year', year)
    .limit(1)

  if (existing?.length) return true

  const lastEmptySyncAt = lastEmptySyncAtByYear.get(year)
  if (lastEmptySyncAt && Date.now() - lastEmptySyncAt < EMPTY_SYNC_RETRY_MS) return false

  console.log(`No meetings found for ${year}, syncing all meetings...`)
  try {
    await syncAllMeetings(supabase, year)
  } catch (error) {
    // Nothing stored for this year yet, so callers can simply carry on without it.
    console.error(`Syncing meetings for ${year} failed:`, error)
  }

  const { data: afterSync } = await supabase
    .from('meetings')
    .select('meeting_key')
    .eq('year', year)
    .limit(1)

  if (afterSync?.length) return true
  lastEmptySyncAtByYear.set(year, Date.now())
  return false
}

async function getUpcomingMeetings(
  supabase: Awaited<ReturnType<typeof createClient>>,
  year: number,
  now: string
) {
  const { data } = await supabase
    .from('meetings')
    .select('*')
    .eq('year', year)
    .gte('date_end', now)
    .order('date_start', { ascending: true })

  return (data ?? []).map(withFreshMeetingCircuitImage)
}

async function getStartedMeetings(
  supabase: Awaited<ReturnType<typeof createClient>>,
  year: number,
  now: string
) {
  const { data } = await supabase
    .from('meetings')
    .select('*')
    .eq('year', year)
    .lt('date_start', now)
    .order('date_start', { ascending: false })

  return (data ?? []).map(withFreshMeetingCircuitImage)
}

function withFreshMeetingCircuitImage(meeting: Meeting): Meeting {
  return { ...meeting, circuit_image: withFreshLocalImage(meeting.circuit_image) }
}

// -----------------------------------------------------------------------------
// Internal sync (OpenF1 → DB)
// -----------------------------------------------------------------------------

/** OpenF1 meetings → `meetings` rows: only non-cancelled Grands Prix (no testing). */
function toMeetingRows(apiMeetings: Record<string, unknown>[]) {
  return apiMeetings
    .filter((m) => m.is_cancelled !== true && String(m.meeting_name ?? '').includes('Grand Prix'))
    .map((m) => ({
      meeting_key: m.meeting_key as number,
      meeting_name: m.meeting_name as string,
      meeting_official_name: m.meeting_official_name,
      location: m.location,
      country_key: m.country_key,
      country_code: m.country_code,
      country_name: m.country_name,
      country_flag: m.country_flag,
      circuit_key: m.circuit_key,
      circuit_short_name: m.circuit_short_name,
      circuit_type: m.circuit_type,
      circuit_image: resolveCircuitImage(m.circuit_key as number, m.circuit_image as string | null | undefined),
      gmt_offset: m.gmt_offset,
      date_start: m.date_start as string,
      date_end: m.date_end as string,
      year: m.year,
    }))
}

async function syncAllMeetings(
  supabase: Awaited<ReturnType<typeof createClient>>,
  year: number
): Promise<void> {
  const res = await openf1Fetch(`/meetings?year=${year}`, OPENF1_FETCH_OPTIONS)
  if (!res.ok) {
    // OpenF1 answers 404 for "no results": the calendar isn't published yet.
    if (res.status === 404) {
      console.log(`No calendar published yet for ${year}`)
      return
    }
    if (res.status === 401) {
      console.warn(
        `Skipping meetings sync for ${year}: OpenF1 is temporarily unavailable during a live session`
      )
      return
    }
    throw new Error(`Meetings API request failed: ${res.statusText}`)
  }

  const rows = toMeetingRows(await res.json())
  if (!rows.length) {
    console.log(`No Grand Prix meetings found for ${year}`)
    return
  }

  // Any visitor's page view can trigger this sync, so don't depend on their RLS rights.
  const writer = getAdminClientIfAvailable() ?? supabase
  const { error } = await writer.from('meetings').upsert(rows, {
    onConflict: 'meeting_key',
    ignoreDuplicates: false,
  })
  if (error) throw error
  console.log(`✓ Synced ${rows.length} meetings for ${year}`)
}

// -----------------------------------------------------------------------------
// Daily calendar refresh (cron)
// -----------------------------------------------------------------------------

export interface CalendarRefreshResult {
  year: number
  /** Race weekends that aren't over yet, created or updated from OpenF1. */
  meetings: number
  sessions: number
  /** Stored sessions that got a new OpenF1 session_key. */
  rekeyed: number
  /** Stored upcoming weekends/sessions that OpenF1 cancelled or dropped. Never deleted automatically: predictions may reference them. */
  stale: { meetingKey: number; sessionKey?: number; name: string }[]
}

/**
 * Bring the stored calendar in line with OpenF1 (new, moved or rescheduled
 * races). Covers the current year, plus next year once this year has no race
 * weekends left. Finished weekends are never touched. Throws on any OpenF1 or
 * database error.
 */
export async function refreshUpcomingCalendar(): Promise<CalendarRefreshResult[]> {
  const currentYear = new Date().getFullYear()

  const current = await refreshCalendarYear(currentYear)
  if (current.meetings > 0) return [current]
  return [current, await refreshCalendarYear(currentYear + 1)]
}

async function fetchFreshOpenF1List(path: string): Promise<Record<string, unknown>[]> {
  const res = await openf1Fetch(path, { cache: 'no-store' })
  if (res.status === 404) return []
  if (!res.ok) throw new Error(`OpenF1 ${path} responded ${res.status}`)
  return res.json()
}

async function refreshCalendarYear(year: number): Promise<CalendarRefreshResult> {
  const admin = createAdminClient()
  const now = new Date()

  // Fetch everything before writing, so a failed request leaves the stored calendar as it was.
  const [apiMeetings, apiSessions] = await Promise.all([
    fetchFreshOpenF1List(`/meetings?year=${year}`),
    fetchFreshOpenF1List(`/sessions?year=${year}`),
  ])

  const meetingRows = toMeetingRows(apiMeetings).filter((m) => new Date(m.date_end) >= now)
  const upcomingKeys = new Set(meetingRows.map((m) => m.meeting_key))
  const sessionRows = toSessionRows(apiSessions).filter((s) => upcomingKeys.has(s.meeting_key))

  const { data: storedUpcoming, error: storedError } = await admin
    .from('meetings')
    .select('meeting_key, meeting_name')
    .eq('year', year)
    .gte('date_end', now.toISOString())
  if (storedError) throw new Error(`Reading stored meetings failed: ${storedError.message}`)

  if (meetingRows.length) {
    const { error } = await admin.from('meetings').upsert(meetingRows, { onConflict: 'meeting_key' })
    if (error) throw new Error(`Saving meetings failed: ${error.message}`)
  }

  // OpenF1 publishes a new season with placeholder session keys (e.g. 92713105)
  // and swaps in the real ones later. Renumber the stored row instead of adding
  // a second one, so the session isn't duplicated and predictions stay attached
  // (needs ON UPDATE CASCADE on predictions.session_key once there are any).
  const { data: storedSessions, error: storedSessionsError } = await admin
    .from('sessions')
    .select('session_key, session_name, meeting_key')
    .in('meeting_key', [...upcomingKeys])
  if (storedSessionsError) throw new Error(`Reading stored sessions failed: ${storedSessionsError.message}`)

  const apiSessionKeys = new Set(sessionRows.map((s) => s.session_key))
  const storedSessionKeys = new Set((storedSessions ?? []).map((s) => s.session_key as number))
  const blockedKeys = new Set<number>()
  const rekeyErrors: string[] = []
  const staleSessions: CalendarRefreshResult['stale'] = []
  let rekeyed = 0

  for (const stored of storedSessions ?? []) {
    if (apiSessionKeys.has(stored.session_key)) continue

    const replacement = sessionRows.find(
      (s) =>
        s.meeting_key === stored.meeting_key &&
        s.session_name === stored.session_name &&
        !storedSessionKeys.has(s.session_key)
    )
    if (!replacement) {
      staleSessions.push({
        meetingKey: stored.meeting_key,
        sessionKey: stored.session_key,
        name: stored.session_name,
      })
      continue
    }

    const { error } = await admin
      .from('sessions')
      .update({ session_key: replacement.session_key })
      .eq('session_key', stored.session_key)
    if (error) {
      // Don't insert the replacement next to the old row; the rest is still saved.
      blockedKeys.add(replacement.session_key)
      rekeyErrors.push(
        `Renumbering session ${stored.session_key} to ${replacement.session_key} failed: ${error.message}`
      )
    } else {
      rekeyed += 1
    }
  }

  const rowsToSave = sessionRows.filter((s) => !blockedKeys.has(s.session_key))
  if (rowsToSave.length) {
    const { error } = await admin.from('sessions').upsert(rowsToSave, { onConflict: 'session_key' })
    if (error) throw new Error(`Saving sessions failed: ${error.message}`)
  }

  if (rekeyErrors.length) throw new Error(rekeyErrors.join('; '))

  const stale: CalendarRefreshResult['stale'] = [
    ...(storedUpcoming ?? [])
      .filter((m) => !upcomingKeys.has(m.meeting_key))
      .map((m) => ({ meetingKey: m.meeting_key as number, name: m.meeting_name as string })),
    ...staleSessions,
  ]
  if (stale.length) {
    console.warn(`Stored ${year} meetings/sessions cancelled or missing at OpenF1:`, stale)
  }

  return { year, meetings: meetingRows.length, sessions: sessionRows.length, rekeyed, stale }
}
