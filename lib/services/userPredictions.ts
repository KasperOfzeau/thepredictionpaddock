import { createClient } from '@/lib/supabase/server'
import type { Prediction, SeasonPrediction } from '@/lib/types'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getQualifyingForMeeting } from '@/lib/services/sessions'
import { getStoredSeasonOutcome } from '@/lib/services/seasonResults'
import type { SeasonOutcome } from '@/lib/seasonScoring'
import { refreshPointsForSession } from '@/lib/services/scoring'

export interface PredictionWithMeta {
  prediction: Prediction
  meetingName: string
  meetingKey: number
  sessionKey: number | null
  sessionName: string | null
  /** Qualifying session key – use this to fetch drivers for accurate data */
  qualifyingSessionKey: number | null
  points: number | null
  dateStart: string
}

/**
 * Fetch a user's last N predictions of one season with meeting info and session key for result/drivers.
 * Pass a client (e.g. admin) when the caller is unauthenticated so RLS does not block reading other users' predictions.
 */
export async function getRecentPredictionsForUser(
  userId: string,
  year: number,
  limit: number | null = 5,
  client?: SupabaseClient
): Promise<PredictionWithMeta[]> {
  const supabase = client ?? (await createClient())

  let query = supabase
    .from('predictions')
    .select('*, sessions!inner(year)')
    .eq('user_id', userId)
    .eq('sessions.year', year)
    .not('session_key', 'is', null)
    .order('updated_at', { ascending: false })

  if (limit != null) {
    query = query.limit(limit)
  }

  const { data: initialRows, error } = await query

  if (error || !initialRows?.length) return []

  let rows = initialRows

  const sessionKeys = Array.from(
    new Set(
      rows
        .map((row) => row.session_key)
        .filter((sessionKey): sessionKey is number => typeof sessionKey === 'number')
    )
  )

  await Promise.all(
    sessionKeys.map((sessionKey) => refreshPointsForSession(sessionKey, supabase))
  )

  const predictionIds = rows.map((row) => row.id)
  const { data: refreshedRows } = await supabase
    .from('predictions')
    .select('*')
    .in('id', predictionIds)

  if (refreshedRows?.length) {
    const refreshedById = new Map(refreshedRows.map((row) => [row.id, row]))
    rows = rows.map((row) => refreshedById.get(row.id) ?? row)
  }

  const meetingIds = Array.from(new Set(rows.map((row) => row.race_id)))

  const [{ data: sessions }, { data: meetings }] = await Promise.all([
    supabase
      .from('sessions')
      .select('session_key, session_name, date_start, meeting_key')
      .in('session_key', sessionKeys),
    supabase
      .from('meetings')
      .select('id, meeting_key, meeting_name, date_start')
      .in('id', meetingIds),
  ])

  const sessionByKey = new Map(
    (sessions ?? []).map((session) => [session.session_key, session])
  )
  const meetingById = new Map(
    (meetings ?? []).map((meeting) => [meeting.id, meeting])
  )
  const meetingKeys = Array.from(
    new Set((meetings ?? []).map((meeting) => meeting.meeting_key))
  )
  const qualifyingByMeetingKey = new Map<number, Awaited<ReturnType<typeof getQualifyingForMeeting>>>()

  await Promise.all(
    meetingKeys.map(async (meetingKey) => {
      const qualifyingSessions = await getQualifyingForMeeting(meetingKey)
      qualifyingByMeetingKey.set(meetingKey, qualifyingSessions)
    })
  )

  const result: PredictionWithMeta[] = []

  for (const row of rows) {
    if (typeof row.session_key !== 'number') continue

    const session = sessionByKey.get(row.session_key)
    const meeting = meetingById.get(row.race_id)
    if (!session || !meeting) continue

    const qualifyingName = session.session_name === 'Sprint'
      ? 'Sprint Qualifying'
      : 'Qualifying'
    const qualifyingSessions = qualifyingByMeetingKey.get(meeting.meeting_key) ?? []
    const qualifyingSession = qualifyingSessions.find((s) => s.session_name === qualifyingName)
      ?? qualifyingSessions[0] ?? null

    const prediction: Prediction = {
      id: row.id,
      user_id: row.user_id,
      race_id: row.race_id,
      session_key: row.session_key,
      position_1: row.position_1,
      position_2: row.position_2,
      position_3: row.position_3,
      position_4: row.position_4,
      position_5: row.position_5,
      position_6: row.position_6,
      position_7: row.position_7,
      position_8: row.position_8,
      position_9: row.position_9,
      position_10: row.position_10,
      points: row.points,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
    result.push({
      prediction,
      meetingName: meeting.meeting_name,
      meetingKey: meeting.meeting_key,
      sessionKey: session.session_key,
      sessionName: session.session_name,
      qualifyingSessionKey: qualifyingSession?.session_key ?? null,
      points: row.points ?? null,
      dateStart: session.date_start,
    })
  }

  return result
}

export interface PredictionOverview {
  /** Years in which the user predicted anything, newest first. */
  years: number[]
  selectedYear: number
  items: PredictionWithMeta[]
  seasonPrediction: SeasonPrediction | null
  /** End-of-season facts for `selectedYear`; null until that season has been scored. */
  seasonOutcome: SeasonOutcome | null
}

/**
 * One year of a user's predictions (races, sprints and season prediction).
 * Falls back to their most recent year when `requestedYear` is missing or has
 * no predictions.
 */
export async function getPredictionOverviewForUser(
  userId: string,
  {
    requestedYear,
    limit,
    client,
  }: { requestedYear?: string | string[]; limit: number | null; client: SupabaseClient }
): Promise<PredictionOverview> {
  const [{ data: predictionRows }, { data: seasonRows }] = await Promise.all([
    client.from('predictions').select('sessions!inner(year)').eq('user_id', userId),
    client.from('season_predictions').select('*').eq('user_id', userId),
  ])

  const seasonPredictions = (seasonRows ?? []) as SeasonPrediction[]
  const predictionYears = ((predictionRows ?? []) as unknown as { sessions: { year: number } }[]).map(
    (row) => row.sessions.year
  )
  const years = Array.from(
    new Set([...predictionYears, ...seasonPredictions.map((season) => season.season_year)])
  ).sort((a, b) => b - a)

  const selectedYear =
    years.find((year) => String(year) === requestedYear) ?? years[0] ?? new Date().getFullYear()

  const [items, seasonOutcome] = await Promise.all([
    getRecentPredictionsForUser(userId, selectedYear, limit, client),
    getStoredSeasonOutcome(selectedYear, client),
  ])

  return {
    years,
    selectedYear,
    items,
    seasonPrediction: seasonPredictions.find((season) => season.season_year === selectedYear) ?? null,
    seasonOutcome,
  }
}
