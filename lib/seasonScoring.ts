import type { SeasonPrediction } from '@/lib/types'

/**
 * Season-prediction scoring. Pure and dependency-free so it runs on the server
 * (persisting `season_predictions.points`) and in client components (the
 * per-category breakdown in SeasonPredictionViewModal) with identical results.
 *
 * The facts it scores against (`SeasonOutcome`) are computed once from OpenF1
 * by lib/services/seasonResults.ts and stored in the `season_results` table.
 */

export const SEASON_POINTS = {
  /** Championship pick in the exact position. */
  championshipExact: 10,
  /** Championship pick that finished in the top 3, but in another position. */
  championshipInTop3: 5,
  /** Fastest pit stop team, most/fewest DNFs, most/fewest overtakes. */
  category: 10,
  /** Safety car guess: max points for an exact guess... */
  safetyCarMax: 10,
  /** ...minus this many points per safety car difference (never below 0). */
  safetyCarPenaltyPerDiff: 1,
} as const

export const SEASON_MAX_POINTS = 120

/**
 * Share of the counted sessions (Grand Prix races + sprints) a driver must have
 * started to be eligible for the most/fewest DNFs and overtakes categories.
 * Keeps one-off stand-ins (1 race, 0 DNFs) from winning "fewest".
 */
export const SEASON_ELIGIBILITY_SHARE = 0.75

export interface SeasonOutcomeDriver {
  fullName: string
  acronym: string
  teamName: string
  teamColour: string
  headshotUrl: string | null
}

export interface SeasonOutcomeDriverStat {
  driverNumber: number
  starts: number
  dnfs: number
  overtakes: number
  eligible: boolean
}

export interface SeasonOutcomePitStop {
  teamName: string
  driverNumber: number
  sessionKey: number
  location: string
  lap: number | null
  stopDuration: number
}

/** Stored as JSON in `season_results.outcome`. */
export interface SeasonOutcome {
  version: 1
  year: number
  computedAt: string
  /** True when computed mid-season (dry run); stored outcomes are always final-season data. */
  isPreview: boolean
  sessionCount: { races: number; sprints: number }
  /** Minimum starts for the most/fewest categories. */
  minStarts: number
  /** Session the final championship standings were taken from. */
  finalSessionKey: number
  driversChampionship: { position: number; driverNumber: number; points: number }[]
  constructorsChampionship: { position: number; teamName: string; points: number }[]
  /** Every stop sharing the season's fastest stationary time. */
  fastestPitStops: SeasonOutcomePitStop[]
  driverStats: SeasonOutcomeDriverStat[]
  safetyCars: number
  /** Display info for every driver that raced, keyed by driver number. */
  drivers: Record<string, SeasonOutcomeDriver>
  /** Display info per team, keyed by normalizeTeamKey(team name). */
  teams: Record<string, { name: string; colour: string }>
  /** Data gaps that were tolerated (only ever set on previews / forced runs). */
  warnings: string[]
}

export type SeasonPredictionPicks = Pick<
  SeasonPrediction,
  | 'constructors_1st'
  | 'constructors_2nd'
  | 'constructors_3rd'
  | 'fastest_pitstop_team'
  | 'drivers_1st'
  | 'drivers_2nd'
  | 'drivers_3rd'
  | 'most_dnfs_driver'
  | 'fewest_dnfs_driver'
  | 'safety_car_count'
  | 'most_overtakes_driver'
  | 'fewest_overtakes_driver'
>

export type SeasonScoreKey = keyof SeasonPredictionPicks

export type SeasonScoreStatus = 'exact' | 'partial' | 'miss' | 'no-pick'

export interface SeasonScoreItem {
  key: SeasonScoreKey
  points: number
  maxPoints: number
  status: SeasonScoreStatus
}

export interface SeasonScore {
  total: number
  items: Record<SeasonScoreKey, SeasonScoreItem>
}

export interface SeasonWinners {
  driversTop3: number[]
  constructorsTop3: string[]
  fastestPitStopTeams: string[]
  mostDnfs: number[]
  fewestDnfs: number[]
  mostOvertakes: number[]
  fewestOvertakes: number[]
  safetyCars: number
}

const TEAM_KEY_ALIASES: Record<string, string> = {
  // Sauber became Audi for 2026; a pick saved from an older roster still means the same team.
  sauber: 'audi',
  kicksauber: 'audi',
  stakef1teamkicksauber: 'audi',
}

/** Comparison key for team names ("Red Bull Racing" → "redbullracing"). */
export function normalizeTeamKey(name: string | null | undefined): string {
  if (!name) return ''
  const key = name.toLowerCase().replace(/[^a-z0-9]/g, '')
  return TEAM_KEY_ALIASES[key] ?? key
}

function driverStatExtremes(
  stats: SeasonOutcomeDriverStat[],
  field: 'dnfs' | 'overtakes',
  mode: 'max' | 'min'
): number[] {
  const eligible = stats.filter((stat) => stat.eligible)
  if (eligible.length === 0) return []
  const values = eligible.map((stat) => stat[field])
  const target = mode === 'max' ? Math.max(...values) : Math.min(...values)
  return eligible.filter((stat) => stat[field] === target).map((stat) => stat.driverNumber)
}

export function getSeasonWinners(outcome: SeasonOutcome): SeasonWinners {
  const byPosition = <T extends { position: number }>(rows: T[]) =>
    [...rows].sort((a, b) => a.position - b.position).slice(0, 3)

  return {
    driversTop3: byPosition(outcome.driversChampionship).map((row) => row.driverNumber),
    constructorsTop3: byPosition(outcome.constructorsChampionship).map((row) => row.teamName),
    fastestPitStopTeams: Array.from(new Set(outcome.fastestPitStops.map((stop) => stop.teamName))),
    mostDnfs: driverStatExtremes(outcome.driverStats, 'dnfs', 'max'),
    fewestDnfs: driverStatExtremes(outcome.driverStats, 'dnfs', 'min'),
    mostOvertakes: driverStatExtremes(outcome.driverStats, 'overtakes', 'max'),
    fewestOvertakes: driverStatExtremes(outcome.driverStats, 'overtakes', 'min'),
    safetyCars: outcome.safetyCars,
  }
}

function item(key: SeasonScoreKey, maxPoints: number, points: number, status: SeasonScoreStatus): SeasonScoreItem {
  return { key, points, maxPoints, status }
}

/**
 * Top-3 picks: exact position first, then "finished in the top 3, other slot".
 * Each actual top-3 entry is credited at most once, so picking the same driver
 * for P1, P2 and P3 can't farm points.
 */
function scoreTopThree(
  keys: [SeasonScoreKey, SeasonScoreKey, SeasonScoreKey],
  picks: (string | null)[],
  actualTop3: string[]
): SeasonScoreItem[] {
  const max = SEASON_POINTS.championshipExact
  const results = keys.map((key, index) =>
    item(key, max, 0, picks[index] ? 'miss' : 'no-pick')
  )
  const credited = new Set<string>()

  picks.forEach((pick, index) => {
    if (pick && actualTop3[index] === pick) {
      results[index] = item(keys[index], max, SEASON_POINTS.championshipExact, 'exact')
      credited.add(pick)
    }
  })

  picks.forEach((pick, index) => {
    if (!pick || results[index].status === 'exact') return
    if (actualTop3.includes(pick) && !credited.has(pick)) {
      results[index] = item(keys[index], max, SEASON_POINTS.championshipInTop3, 'partial')
      credited.add(pick)
    }
  })

  return results
}

function scoreChoice(key: SeasonScoreKey, pick: string | null, winners: string[]): SeasonScoreItem {
  const max = SEASON_POINTS.category
  if (!pick) return item(key, max, 0, 'no-pick')
  return winners.includes(pick) ? item(key, max, max, 'exact') : item(key, max, 0, 'miss')
}

function scoreSafetyCars(pick: number | null, actual: number): SeasonScoreItem {
  const max = SEASON_POINTS.safetyCarMax
  if (pick == null) return item('safety_car_count', max, 0, 'no-pick')
  const diff = Math.abs(pick - actual)
  const points = Math.max(0, max - diff * SEASON_POINTS.safetyCarPenaltyPerDiff)
  const status: SeasonScoreStatus = diff === 0 ? 'exact' : points > 0 ? 'partial' : 'miss'
  return item('safety_car_count', max, points, status)
}

const driverKey = (driverNumber: number | null) => (driverNumber == null ? null : String(driverNumber))
const teamKey = (teamName: string | null) => normalizeTeamKey(teamName) || null

export function scoreSeasonPrediction(
  prediction: SeasonPredictionPicks,
  outcome: SeasonOutcome
): SeasonScore {
  const winners = getSeasonWinners(outcome)

  const scored: SeasonScoreItem[] = [
    ...scoreTopThree(
      ['drivers_1st', 'drivers_2nd', 'drivers_3rd'],
      [prediction.drivers_1st, prediction.drivers_2nd, prediction.drivers_3rd].map(driverKey),
      winners.driversTop3.map(String)
    ),
    ...scoreTopThree(
      ['constructors_1st', 'constructors_2nd', 'constructors_3rd'],
      [prediction.constructors_1st, prediction.constructors_2nd, prediction.constructors_3rd].map(teamKey),
      winners.constructorsTop3.map(normalizeTeamKey)
    ),
    scoreChoice(
      'fastest_pitstop_team',
      teamKey(prediction.fastest_pitstop_team),
      winners.fastestPitStopTeams.map(normalizeTeamKey)
    ),
    scoreChoice('most_dnfs_driver', driverKey(prediction.most_dnfs_driver), winners.mostDnfs.map(String)),
    scoreChoice('fewest_dnfs_driver', driverKey(prediction.fewest_dnfs_driver), winners.fewestDnfs.map(String)),
    scoreChoice(
      'most_overtakes_driver',
      driverKey(prediction.most_overtakes_driver),
      winners.mostOvertakes.map(String)
    ),
    scoreChoice(
      'fewest_overtakes_driver',
      driverKey(prediction.fewest_overtakes_driver),
      winners.fewestOvertakes.map(String)
    ),
    scoreSafetyCars(prediction.safety_car_count, winners.safetyCars),
  ]

  const items = Object.fromEntries(scored.map((entry) => [entry.key, entry])) as Record<
    SeasonScoreKey,
    SeasonScoreItem
  >
  const total = scored.reduce((sum, entry) => sum + entry.points, 0)
  return { total, items }
}

/**
 * Shape check for a stored outcome (the JSON can be edited by hand in
 * Supabase); a malformed row is treated as "no outcome" instead of crashing
 * the leaderboard.
 */
export function isSeasonOutcome(value: unknown): value is SeasonOutcome {
  if (!value || typeof value !== 'object') return false
  const outcome = value as Partial<SeasonOutcome>
  return (
    outcome.version === 1 &&
    typeof outcome.year === 'number' &&
    Array.isArray(outcome.driversChampionship) &&
    Array.isArray(outcome.constructorsChampionship) &&
    Array.isArray(outcome.fastestPitStops) &&
    Array.isArray(outcome.driverStats) &&
    typeof outcome.safetyCars === 'number' &&
    !!outcome.drivers &&
    typeof outcome.drivers === 'object' &&
    !!outcome.teams &&
    typeof outcome.teams === 'object'
  )
}

export function hasAnySeasonPick(prediction: SeasonPredictionPicks): boolean {
  return (
    !!prediction.constructors_1st ||
    !!prediction.constructors_2nd ||
    !!prediction.constructors_3rd ||
    !!prediction.fastest_pitstop_team ||
    prediction.drivers_1st != null ||
    prediction.drivers_2nd != null ||
    prediction.drivers_3rd != null ||
    prediction.most_dnfs_driver != null ||
    prediction.fewest_dnfs_driver != null ||
    prediction.safety_car_count != null ||
    prediction.most_overtakes_driver != null ||
    prediction.fewest_overtakes_driver != null
  )
}
