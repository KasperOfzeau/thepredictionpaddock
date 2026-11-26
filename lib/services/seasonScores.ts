import { createAdminClient } from '@/lib/supabase/admin'
import { getLastEvent } from '@/lib/services/meetings'
import { refreshPointsForSession } from '@/lib/services/scoring'
import { getStoredSeasonOutcome } from '@/lib/services/seasonResults'
import { scoreSeasonPrediction, type SeasonOutcome, type SeasonPredictionPicks } from '@/lib/seasonScoring'
import type { SupabaseClient } from '@supabase/supabase-js'

const CURRENT_YEAR = new Date().getFullYear()

/**
 * Returns the end time of the last finished race/sprint (ISO string).
 * Used to decide if cached season scores are still valid.
 * Returns null on error (e.g. RLS when not logged in) so callers can still proceed.
 */
export async function getLastFinishedRaceEnd(): Promise<string | null> {
  try {
    const last = await getLastEvent()
    return last?.session?.date_end ?? null
  } catch {
    return null
  }
}

/**
 * Refresh points for finished sessions that affect the requested users.
 * Results are fetched from OpenF1 once per session (in parallel); if a result
 * is unavailable, existing stored points are left untouched.
 */
async function refreshAvailablePredictionPointsForUsers(
  admin: ReturnType<typeof createAdminClient>,
  userIds: string[],
  year: number
): Promise<Set<string>> {
  const updatedUserIds = new Set<string>()
  if (userIds.length === 0) return updatedUserIds

  const { data: predictionSessions, error } = await admin
    .from('predictions')
    .select('session_key, meetings!inner(year)')
    .in('user_id', userIds)
    .not('session_key', 'is', null)
    .eq('meetings.year', year)

  if (error || !predictionSessions?.length) {
    if (error) console.error('Error fetching prediction sessions:', error)
    return updatedUserIds
  }

  const sessionKeys = Array.from(
    new Set(
      predictionSessions
        .map((row: { session_key: number | null }) => row.session_key)
        .filter((sessionKey): sessionKey is number => typeof sessionKey === 'number')
    )
  )

  const results = await Promise.all(
    sessionKeys.map((sessionKey) => refreshPointsForSession(sessionKey, admin))
  )
  results.forEach((updatedForSession) => {
    updatedForSession.forEach((userId) => updatedUserIds.add(userId))
  })

  return updatedUserIds
}

const PAGE_SIZE = 1000

/** Columns needed to score a season prediction (never the user-writable `points`). */
const SEASON_PICK_COLUMNS =
  'id, user_id, points, constructors_1st, constructors_2nd, constructors_3rd, fastest_pitstop_team, ' +
  'drivers_1st, drivers_2nd, drivers_3rd, most_dnfs_driver, fewest_dnfs_driver, safety_car_count, ' +
  'most_overtakes_driver, fewest_overtakes_driver'

type SeasonPickRow = SeasonPredictionPicks & { id: string; user_id: string; points: number | null }

/**
 * Read every row of a query, `PAGE_SIZE` at a time. PostgREST caps responses
 * (1000 rows by default), so a single select silently truncates large sets.
 * The query must have a stable order for the pages to line up.
 */
async function fetchAllPages<T>(
  fetchPage: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>
): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await fetchPage(from, from + PAGE_SIZE - 1)
    if (error) throw new Error(error.message)
    rows.push(...((data ?? []) as T[]))
    if (!data || data.length < PAGE_SIZE) return rows
  }
}

async function fetchSeasonPickRows(supabase: SupabaseClient, year: number): Promise<SeasonPickRow[]> {
  return fetchAllPages<SeasonPickRow>((from, to) =>
    supabase
      .from('season_predictions')
      .select(SEASON_PICK_COLUMNS)
      .eq('season_year', year)
      .order('id')
      .range(from, to)
  )
}

/**
 * Season prediction score per user, computed from their picks and the stored
 * season outcome. Empty until the season has an outcome. The `points` column
 * is deliberately not used: users can write their own row from the browser.
 */
async function getSeasonPredictionScores(
  supabase: SupabaseClient,
  userIds: string[],
  year: number
): Promise<Map<string, number>> {
  const scores = new Map<string, number>()
  const outcome = await getStoredSeasonOutcome(year, supabase)
  if (!outcome) return scores

  const wanted = new Set(userIds)
  for (const row of await fetchSeasonPickRows(supabase, year)) {
    if (wanted.has(row.user_id)) scores.set(row.user_id, scoreSeasonPrediction(row, outcome).total)
  }
  return scores
}

/**
 * Persist `season_predictions.points` (service role) so the column mirrors the
 * computed score, e.g. for SQL queries. Totals and the UI never read it.
 * `updated_at` is left alone: it records the user's own last edit.
 * Returns the number of rows whose points changed.
 */
export async function refreshSeasonPredictionPoints(
  admin: SupabaseClient,
  year: number,
  options: { outcome?: SeasonOutcome | null } = {}
): Promise<number> {
  const outcome =
    options.outcome !== undefined ? options.outcome : await getStoredSeasonOutcome(year, admin)
  if (!outcome) return 0

  const changed = (await fetchSeasonPickRows(admin, year))
    .map((row) => ({ row, points: scoreSeasonPrediction(row, outcome).total }))
    .filter(({ row, points }) => row.points !== points)

  let updatedCount = 0
  for (let index = 0; index < changed.length; index += 10) {
    const batch = changed.slice(index, index + 10)
    const updates = await Promise.all(
      batch.map(({ row, points }) => admin.from('season_predictions').update({ points }).eq('id', row.id))
    )
    updates.forEach(({ error: updateError }) => {
      if (updateError) console.error('Error saving season prediction points:', updateError)
      else updatedCount += 1
    })
  }
  return updatedCount
}

/**
 * Compute total points for users in a given season: their race predictions in
 * that year plus their season prediction score (once the season has an outcome).
 */
async function computeSeasonPointsForUsers(
  supabase: SupabaseClient,
  userIds: string[],
  year: number
): Promise<Record<string, number>> {
  const totals = Object.fromEntries(userIds.map((userId) => [userId, 0]))
  if (userIds.length === 0) return totals

  let raceRows: { user_id: string; points?: number | null }[]
  try {
    raceRows = await fetchAllPages((from, to) =>
      supabase
        .from('predictions')
        .select('user_id, points, meetings!inner(year)')
        .in('user_id', userIds)
        .eq('meetings.year', year)
        .order('id')
        .range(from, to)
    )
  } catch (error) {
    console.error('Error computing season points:', error)
    return totals
  }

  for (const row of raceRows) {
    totals[row.user_id] = (totals[row.user_id] ?? 0) + (row.points ?? 0)
  }

  try {
    const seasonScores = await getSeasonPredictionScores(supabase, userIds, year)
    seasonScores.forEach((points, userId) => {
      totals[userId] = (totals[userId] ?? 0) + points
    })
  } catch (error) {
    console.error('Error adding season prediction points:', error)
  }

  return totals
}

async function upsertSeasonPointsForUsers(
  supabase: SupabaseClient,
  totals: Record<string, number>,
  year: number
): Promise<void> {
  const now = new Date().toISOString()
  const rows = Object.entries(totals).map(([userId, points]) => ({
    user_id: userId,
    season_year: year,
    points,
    updated_at: now,
  }))

  if (rows.length === 0) return

  const { error } = await supabase
    .from('user_season_scores')
    .upsert(rows, { onConflict: 'user_id,season_year' })

  if (error) {
    console.error('Error saving season points:', error)
  }
}

export async function refreshUserSeasonPoints(
  userId: string,
  year: number = CURRENT_YEAR,
  client?: SupabaseClient
): Promise<number> {
  const supabase = client ?? createAdminClient()
  const totals = await computeSeasonPointsForUsers(supabase, [userId], year)
  await upsertSeasonPointsForUsers(supabase, totals, year)
  return totals[userId] ?? 0
}

/**
 * Refresh available race points, then recompute and save season points for one user.
 */
export async function getOrComputeUserSeasonPoints(
  userId: string,
  year: number = CURRENT_YEAR
): Promise<number> {
  const result = await getOrComputeSeasonPointsForUsers([userId], year)
  return result[userId] ?? 0
}

async function computeAndPersistSeasonPointsForUsers(
  userIds: string[],
  year: number
): Promise<Record<string, number>> {
  const admin = createAdminClient()

  await refreshAvailablePredictionPointsForUsers(admin, userIds, year)
  const result = await computeSeasonPointsForUsers(admin, userIds, year)
  await upsertSeasonPointsForUsers(admin, result, year)
  return result
}

/**
 * Refresh available race points, then recompute and save season points for multiple users.
 * Returns a map of user_id -> points.
 *
 * Not cached itself: this is expensive (OpenF1 + DB writes), so callers must
 * cache around it. The global leaderboard does (60s `unstable_cache`), and pool
 * pages read from that same cache. A second cache layer here would make the
 * leaderboard lag an extra cycle and let per-pool entries drift out of sync.
 */
export async function getOrComputeSeasonPointsForUsers(
  userIds: string[],
  year: number = CURRENT_YEAR
): Promise<Record<string, number>> {
  if (userIds.length === 0) return {}

  const canonicalUserIds = Array.from(new Set(userIds)).sort()
  return computeAndPersistSeasonPointsForUsers(canonicalUserIds, year)
}
