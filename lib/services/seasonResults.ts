import 'server-only'

import type { SupabaseClient } from '@supabase/supabase-js'
import { openf1Fetch } from '@/lib/services/openf1'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  SEASON_ELIGIBILITY_SHARE,
  isSeasonOutcome,
  normalizeTeamKey,
  type SeasonOutcome,
  type SeasonOutcomeDriver,
  type SeasonOutcomeDriverStat,
  type SeasonOutcomePitStop,
} from '@/lib/seasonScoring'

/**
 * End-of-season facts for scoring season predictions, computed from OpenF1.
 *
 * Counted sessions are every non-cancelled Grand Prix race and sprint of the
 * year. A handful of season-wide requests (filtered by meeting_key range, then
 * narrowed to the counted session keys) replace ~150 per-session requests.
 */

/** Wait this long after the final race before computing results, so OpenF1 has published stationary pit times and the final classification. */
export const SEASON_RESULTS_DELAY_HOURS = 6
/** Until this long after the final race every cron run recomputes (late penalties, data corrections); after that the stored outcome is final. */
export const SEASON_RESULTS_FINAL_AFTER_HOURS = 48

/** Overtakes of a driver who is in the pit lane are position changes, not passes. */
const PIT_WINDOW_BEFORE_MS = 30_000
const PIT_WINDOW_AFTER_MS = 15_000
const DEFAULT_PIT_LANE_SECONDS = 25
const MAX_PIT_LANE_SECONDS = 90
/** Anything quicker is a timing glitch (the record is ~1.8 s). */
const MIN_PLAUSIBLE_STOP_SECONDS = 1.5
/** A safety car re-deployed this soon after "SAFETY CAR IN THIS LAP" never left the track: same period. */
const SAFETY_CAR_REDEPLOY_MERGE_MS = 60_000

const OPENF1_TIMEOUT_MS = 25_000
const OPENF1_CONCURRENCY = 3

const HOUR_MS = 60 * 60 * 1000

export class SeasonDataIncompleteError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SeasonDataIncompleteError'
  }
}

export interface SeasonSession {
  sessionKey: number
  meetingKey: number
  name: 'Race' | 'Sprint'
  location: string
  dateStart: string
  dateEnd: string | null
}

interface OpenF1Session {
  session_key: number
  meeting_key: number
  session_name: string
  location: string
  date_start: string
  date_end: string | null
  is_cancelled?: boolean | null
}

interface OpenF1SessionResult {
  session_key: number
  driver_number: number
  points: number | null
  dnf: boolean | null
  dns: boolean | null
}

interface OpenF1Pit {
  session_key: number
  driver_number: number
  date: string
  lap_number: number | null
  lane_duration: number | null
  pit_duration: number | null
  stop_duration: number | null
}

interface OpenF1Overtake {
  session_key: number
  overtaking_driver_number: number
  overtaken_driver_number: number
  date: string
}

interface OpenF1RaceControl {
  session_key: number
  date: string
  category: string | null
  message: string | null
}

interface OpenF1Driver {
  session_key: number
  driver_number: number
  full_name: string | null
  name_acronym: string | null
  team_name: string | null
  team_colour: string | null
  headshot_url: string | null
}

interface OpenF1ChampionshipRow {
  position_current: number | null
  points_start: number | null
  points_current: number | null
}

interface OpenF1ChampionshipDriver extends OpenF1ChampionshipRow {
  driver_number: number
}

interface OpenF1ChampionshipTeam extends OpenF1ChampionshipRow {
  team_name: string
}

/**
 * Final standings: points before the last race plus the points in its result.
 * OpenF1's own `points_current` comes from live timing and can miss a penalty
 * given after the flag (Abu Dhabi 2026), while the race result does include it.
 * Equal points keep OpenF1's order.
 */
function rankChampionship<T extends OpenF1ChampionshipRow>(
  rows: T[],
  getFinalRacePoints: (row: T) => number
): { row: T; position: number; points: number }[] {
  return rows
    .filter((row) => row.position_current != null)
    .map((row) => ({
      row,
      points: row.points_start == null ? row.points_current ?? 0 : row.points_start + getFinalRacePoints(row),
    }))
    .sort((a, b) => b.points - a.points || (a.row.position_current ?? 0) - (b.row.position_current ?? 0))
    .map((entry, index) => ({ ...entry, position: index + 1 }))
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * GET an OpenF1 list endpoint. OpenF1 answers 404 for "no results", which is
 * an empty list here. Retries rate limits and server errors with backoff.
 * Uncached: these responses can exceed Next's 2 MB fetch-cache limit and the
 * results are persisted in `season_results` anyway.
 */
async function fetchOpenF1List<T>(path: string, attempts = 4): Promise<T[]> {
  let lastError: unknown = null
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(1000 * 2 ** (attempt - 1))
    try {
      const res = await openf1Fetch(path, {
        cache: 'no-store',
        signal: AbortSignal.timeout(OPENF1_TIMEOUT_MS),
      })
      if (res.status === 404) return []
      if (res.ok) {
        const data: unknown = await res.json()
        if (!Array.isArray(data)) throw new Error(`Unexpected OpenF1 response for ${path}`)
        return data as T[]
      }
      lastError = new Error(`OpenF1 ${path} responded ${res.status}`)
      if (res.status !== 429 && res.status < 500) break
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`OpenF1 request failed: ${path}`)
}

/** Run async tasks with at most `limit` in flight (OpenF1 rate limits). */
async function runLimited<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results = new Array<T>(tasks.length)
  let next = 0
  const worker = async () => {
    while (next < tasks.length) {
      const index = next++
      results[index] = await tasks[index]()
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker))
  return results
}

/**
 * Safety car periods: each "SAFETY CAR DEPLOYED", except a re-deployment
 * within a minute of "SAFETY CAR IN THIS LAP" (the car never came in).
 * VSC messages ("VSC DEPLOYED") don't match.
 */
function countSafetyCarPeriods(messages: OpenF1RaceControl[]): number {
  const bySession = new Map<number, OpenF1RaceControl[]>()
  for (const message of messages) {
    if (message.category !== 'SafetyCar') continue
    const list = bySession.get(message.session_key) ?? []
    list.push(message)
    bySession.set(message.session_key, list)
  }

  let periods = 0
  for (const list of bySession.values()) {
    const seen = new Set<string>()
    let lastInThisLapAt: number | null = null
    const sorted = [...list].sort((a, b) => Date.parse(a.date) - Date.parse(b.date))
    for (const message of sorted) {
      const text = (message.message ?? '').trim().toUpperCase()
      const at = Date.parse(message.date)
      if (text.startsWith('SAFETY CAR IN THIS LAP')) {
        lastInThisLapAt = at
      } else if (text.startsWith('SAFETY CAR DEPLOYED')) {
        const duplicateKey = `${message.date}|${text}`
        if (seen.has(duplicateKey)) continue
        seen.add(duplicateKey)
        const isRedeploy = lastInThisLapAt != null && at - lastInThisLapAt <= SAFETY_CAR_REDEPLOY_MERGE_MS
        if (!isRedeploy) periods += 1
        lastInThisLapAt = null
      }
    }
  }
  return periods
}

function sessionEndMs(session: SeasonSession): number {
  return Date.parse(session.dateEnd ?? session.dateStart)
}

/** Non-cancelled Grand Prix races and sprints of a season, in chronological order. */
export async function getSeasonSessions(year: number): Promise<SeasonSession[]> {
  const rows = await fetchOpenF1List<OpenF1Session>(`/sessions?year=${year}&session_type=Race`)
  return rows
    .filter((row) => !row.is_cancelled && (row.session_name === 'Race' || row.session_name === 'Sprint'))
    .map((row) => ({
      sessionKey: row.session_key,
      meetingKey: row.meeting_key,
      name: row.session_name as SeasonSession['name'],
      location: row.location,
      dateStart: row.date_start,
      dateEnd: row.date_end,
    }))
    .sort((a, b) => Date.parse(a.dateStart) - Date.parse(b.dateStart))
}

/** End time of the season's final Grand Prix, or null when the season has no races. */
export function getFinalRaceEnd(sessions: SeasonSession[]): Date | null {
  const races = sessions.filter((session) => session.name === 'Race')
  const finalRace = races[races.length - 1]
  return finalRace ? new Date(sessionEndMs(finalRace)) : null
}

export function getSeasonResultsSchedule(sessions: SeasonSession[]) {
  const finalRaceEnd = getFinalRaceEnd(sessions)
  if (!finalRaceEnd) return null
  return {
    finalRaceEnd,
    availableAt: new Date(finalRaceEnd.getTime() + SEASON_RESULTS_DELAY_HOURS * HOUR_MS),
    finalAt: new Date(finalRaceEnd.getTime() + SEASON_RESULTS_FINAL_AFTER_HOURS * HOUR_MS),
  }
}

function groupCount<T>(rows: T[], keyOf: (row: T) => number): Map<number, number> {
  const counts = new Map<number, number>()
  for (const row of rows) counts.set(keyOf(row), (counts.get(keyOf(row)) ?? 0) + 1)
  return counts
}

export interface ComputeSeasonOutcomeOptions {
  /** Score the season so far: only finished sessions, latest finished GP as "final" standings. */
  preview?: boolean
  /** Record data gaps as warnings instead of failing. */
  allowIncomplete?: boolean
  /** Reuse an already fetched session list. */
  sessions?: SeasonSession[]
  now?: Date
}

export async function computeSeasonOutcome(
  year: number,
  { preview = false, allowIncomplete = preview, sessions: knownSessions, now = new Date() }: ComputeSeasonOutcomeOptions = {}
): Promise<SeasonOutcome> {
  const allSessions = knownSessions ?? (await getSeasonSessions(year))
  const finished = allSessions.filter((session) => sessionEndMs(session) <= now.getTime())
  if (!preview && finished.length < allSessions.length) {
    throw new SeasonDataIncompleteError(`The ${year} season still has sessions to run.`)
  }

  const sessions = preview ? finished : allSessions
  const races = sessions.filter((session) => session.name === 'Race')
  const finalRace = races[races.length - 1]
  if (!finalRace) {
    throw new SeasonDataIncompleteError(`No finished Grand Prix found for ${year}.`)
  }

  const sessionKeys = new Set(sessions.map((session) => session.sessionKey))
  const sessionByKey = new Map(sessions.map((session) => [session.sessionKey, session]))
  const sessionOrder = new Map(sessions.map((session, index) => [session.sessionKey, index]))
  const meetingKeys = sessions.map((session) => session.meetingKey)
  // Meeting keys aren't contiguous per season (added/replaced events, testing),
  // so the range only bounds the request; rows are narrowed to counted sessions.
  const range = `meeting_key>=${Math.min(...meetingKeys)}&meeting_key<=${Math.max(...meetingKeys)}`
  const counted = <T extends { session_key: number }>(rows: T[]) =>
    rows.filter((row) => sessionKeys.has(row.session_key))

  let results: OpenF1SessionResult[] = []
  let pits: OpenF1Pit[] = []
  let overtakes: OpenF1Overtake[] = []
  let raceControl: OpenF1RaceControl[] = []
  let driverRows: OpenF1Driver[] = []
  let championshipDrivers: OpenF1ChampionshipDriver[] = []
  let championshipTeams: OpenF1ChampionshipTeam[] = []

  await runLimited<void>(
    [
      async () => { results = counted(await fetchOpenF1List<OpenF1SessionResult>(`/session_result?${range}`)) },
      async () => { pits = counted(await fetchOpenF1List<OpenF1Pit>(`/pit?${range}`)) },
      async () => { overtakes = counted(await fetchOpenF1List<OpenF1Overtake>(`/overtakes?${range}`)) },
      async () => {
        raceControl = counted(await fetchOpenF1List<OpenF1RaceControl>(`/race_control?${range}&category=SafetyCar`))
      },
      async () => { driverRows = counted(await fetchOpenF1List<OpenF1Driver>(`/drivers?${range}`)) },
      async () => {
        championshipDrivers = await fetchOpenF1List<OpenF1ChampionshipDriver>(
          `/championship_drivers?session_key=${finalRace.sessionKey}`
        )
      },
      async () => {
        championshipTeams = await fetchOpenF1List<OpenF1ChampionshipTeam>(
          `/championship_teams?session_key=${finalRace.sessionKey}`
        )
      },
    ],
    OPENF1_CONCURRENCY
  )

  // --- Completeness: better to retry later than to score on partial data ---
  const warnings: string[] = []
  const resultCounts = groupCount(results, (row) => row.session_key)
  const driverCounts = groupCount(driverRows, (row) => row.session_key)
  const overtakeCounts = groupCount(overtakes, (row) => row.session_key)
  const timedStopCounts = groupCount(
    pits.filter((pit) => typeof pit.stop_duration === 'number'),
    (row) => row.session_key
  )
  for (const session of sessions) {
    const label = `${session.location} ${session.name === 'Sprint' ? 'sprint' : 'GP'}`
    if ((resultCounts.get(session.sessionKey) ?? 0) < 10) warnings.push(`${label}: no complete result`)
    if (!driverCounts.has(session.sessionKey)) warnings.push(`${label}: no driver list`)
    // Sprints usually have no stops; every Grand Prix has stops and overtakes.
    if (session.name === 'Race') {
      if (!timedStopCounts.has(session.sessionKey)) warnings.push(`${label}: no stationary pit stop times`)
      if (!overtakeCounts.has(session.sessionKey)) warnings.push(`${label}: no overtakes`)
    }
  }
  if (championshipDrivers.length < 3) warnings.push('final drivers’ standings missing')
  if (championshipTeams.length < 3) warnings.push('final constructors’ standings missing')
  if (warnings.length > 0 && !allowIncomplete) {
    throw new SeasonDataIncompleteError(`Incomplete OpenF1 data: ${warnings.join('; ')}`)
  }

  // --- Driver display info + team per session (latest non-empty values win) ---
  const sortedDriverRows = [...driverRows].sort(
    (a, b) => (sessionOrder.get(a.session_key) ?? 0) - (sessionOrder.get(b.session_key) ?? 0)
  )
  const drivers: Record<string, SeasonOutcomeDriver> = {}
  const teams: SeasonOutcome['teams'] = {}
  const teamBySessionDriver = new Map<string, string>()
  for (const row of sortedDriverRows) {
    const key = String(row.driver_number)
    const previous = drivers[key]
    drivers[key] = {
      fullName: row.full_name || previous?.fullName || `#${row.driver_number}`,
      acronym: row.name_acronym || previous?.acronym || String(row.driver_number),
      teamName: row.team_name || previous?.teamName || '',
      teamColour: row.team_colour || previous?.teamColour || '',
      headshotUrl: row.headshot_url || previous?.headshotUrl || null,
    }
    if (row.team_name) {
      teamBySessionDriver.set(`${row.session_key}:${row.driver_number}`, row.team_name)
      const teamKey = normalizeTeamKey(row.team_name)
      teams[teamKey] = {
        name: row.team_name,
        colour: row.team_colour || teams[teamKey]?.colour || '',
      }
    }
  }

  // --- Starts and DNFs ---
  const stats = new Map<number, Omit<SeasonOutcomeDriverStat, 'eligible'>>()
  const statFor = (driverNumber: number) => {
    let stat = stats.get(driverNumber)
    if (!stat) {
      stat = { driverNumber, starts: 0, dnfs: 0, overtakes: 0 }
      stats.set(driverNumber, stat)
    }
    return stat
  }
  for (const row of results) {
    if (row.dns) continue
    const stat = statFor(row.driver_number)
    stat.starts += 1
    if (row.dnf) stat.dnfs += 1
  }

  // --- Overtakes, minus position changes while the overtaken car was in the pit lane ---
  const pitWindows = new Map<string, [number, number][]>()
  for (const pit of pits) {
    const start = Date.parse(pit.date)
    if (Number.isNaN(start)) continue
    const laneSeconds = Math.min(
      pit.lane_duration ?? pit.pit_duration ?? DEFAULT_PIT_LANE_SECONDS,
      MAX_PIT_LANE_SECONDS
    )
    const key = `${pit.session_key}:${pit.driver_number}`
    const windows = pitWindows.get(key) ?? []
    windows.push([start - PIT_WINDOW_BEFORE_MS, start + laneSeconds * 1000 + PIT_WINDOW_AFTER_MS])
    pitWindows.set(key, windows)
  }
  for (const overtake of overtakes) {
    const at = Date.parse(overtake.date)
    const windows = pitWindows.get(`${overtake.session_key}:${overtake.overtaken_driver_number}`)
    if (windows?.some(([from, to]) => at >= from && at <= to)) continue
    statFor(overtake.overtaking_driver_number).overtakes += 1
  }

  const minStarts = Math.ceil(sessions.length * SEASON_ELIGIBILITY_SHARE)
  const driverStats: SeasonOutcomeDriverStat[] = Array.from(stats.values())
    .map((stat) => ({ ...stat, eligible: stat.starts >= minStarts }))
    .sort((a, b) => a.driverNumber - b.driverNumber)

  // --- Fastest stationary pit stop (ties: every team on that time) ---
  const timedStops = pits.filter(
    (pit): pit is OpenF1Pit & { stop_duration: number } =>
      typeof pit.stop_duration === 'number' && pit.stop_duration >= MIN_PLAUSIBLE_STOP_SECONDS
  )
  const fastestTime = timedStops.length > 0 ? Math.min(...timedStops.map((pit) => pit.stop_duration)) : null
  const fastestPitStops: SeasonOutcomePitStop[] =
    fastestTime == null
      ? []
      : timedStops
          .filter((pit) => Math.abs(pit.stop_duration - fastestTime) < 1e-6)
          .map((pit) => ({
            teamName:
              teamBySessionDriver.get(`${pit.session_key}:${pit.driver_number}`) ??
              drivers[String(pit.driver_number)]?.teamName ??
              'Unknown',
            driverNumber: pit.driver_number,
            sessionKey: pit.session_key,
            location: sessionByKey.get(pit.session_key)?.location ?? '',
            lap: pit.lap_number ?? null,
            stopDuration: pit.stop_duration,
          }))
          .sort((a, b) => (sessionOrder.get(a.sessionKey) ?? 0) - (sessionOrder.get(b.sessionKey) ?? 0))
  if (fastestPitStops.length === 0) warnings.push('no stationary pit stop times at all')

  // --- Championship points scored in the final race ---
  const finalPointsByDriver = new Map<number, number>()
  const finalPointsByTeam = new Map<string, number>()
  for (const row of results) {
    if (row.session_key !== finalRace.sessionKey) continue
    const points = row.points ?? 0
    const team = normalizeTeamKey(teamBySessionDriver.get(`${row.session_key}:${row.driver_number}`))
    finalPointsByDriver.set(row.driver_number, points)
    finalPointsByTeam.set(team, (finalPointsByTeam.get(team) ?? 0) + points)
  }

  return {
    version: 1,
    year,
    computedAt: new Date().toISOString(),
    isPreview: preview,
    sessionCount: {
      races: races.length,
      sprints: sessions.length - races.length,
    },
    minStarts,
    finalSessionKey: finalRace.sessionKey,
    driversChampionship: rankChampionship(
      championshipDrivers,
      (row) => finalPointsByDriver.get(row.driver_number) ?? 0
    ).map(({ row, position, points }) => ({ position, driverNumber: row.driver_number, points })),
    constructorsChampionship: rankChampionship(
      championshipTeams,
      (row) => finalPointsByTeam.get(normalizeTeamKey(row.team_name)) ?? 0
    ).map(({ row, position, points }) => ({ position, teamName: row.team_name, points })),
    fastestPitStops,
    driverStats,
    safetyCars: countSafetyCarPeriods(raceControl),
    drivers,
    teams,
    warnings,
  }
}

// -----------------------------------------------------------------------------
// Storage (`season_results`, see supabase/migrations/20261126_season_results.sql)
// -----------------------------------------------------------------------------

export interface StoredSeasonResult {
  outcome: SeasonOutcome
  computedAt: string
  isLocked: boolean
}

let warnedMissingTable = false

/**
 * Stored outcome for a season, or null when none exists yet. Never throws, so
 * pages and the leaderboard keep working before the migration has been run.
 */
export async function getStoredSeasonResult(
  year: number,
  client?: SupabaseClient
): Promise<StoredSeasonResult | null> {
  try {
    const supabase = client ?? createAdminClient()
    const { data, error } = await supabase
      .from('season_results')
      .select('outcome, computed_at, is_locked')
      .eq('season_year', year)
      .maybeSingle()

    if (error) {
      const missingTable = error.code === 'PGRST205' || error.code === '42P01'
      if (!missingTable || !warnedMissingTable) {
        console.error('Error fetching season results:', error.message)
        if (missingTable) warnedMissingTable = true
      }
      return null
    }
    if (!data?.outcome) return null
    if (!isSeasonOutcome(data.outcome)) {
      console.error(`season_results ${year}: outcome JSON has an unexpected shape, ignoring it`)
      return null
    }

    return {
      outcome: data.outcome as SeasonOutcome,
      computedAt: data.computed_at as string,
      isLocked: !!data.is_locked,
    }
  } catch (error) {
    console.error('Error in getStoredSeasonResult:', error)
    return null
  }
}

export async function getStoredSeasonOutcome(
  year: number,
  client?: SupabaseClient
): Promise<SeasonOutcome | null> {
  return (await getStoredSeasonResult(year, client))?.outcome ?? null
}

/** Insert or replace a season's outcome. Leaves `is_locked` untouched. */
export async function saveSeasonOutcome(admin: SupabaseClient, outcome: SeasonOutcome): Promise<void> {
  const { error } = await admin
    .from('season_results')
    .upsert(
      { season_year: outcome.year, outcome, computed_at: outcome.computedAt },
      { onConflict: 'season_year' }
    )
  if (error) throw new Error(`Saving season results failed: ${error.message}`)
}
