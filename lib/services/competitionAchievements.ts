import 'server-only'

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllPages } from '@/lib/supabase/fetchAllPages'
import { awardProgress, getProgressByUser } from '@/lib/services/achievements'
import { getSeasonSessions, getStoredSeasonOutcome } from '@/lib/services/seasonResults'
import { fetchSeasonPickRows } from '@/lib/services/seasonScores'
import { scoreSeasonPrediction } from '@/lib/seasonScoring'

/**
 * Achievements that compare users with each other, so they run from cron
 * instead of from a user's own action.
 */

const HOUR_MS = 60 * 60 * 1000

/** Wait this long after a race, so a provisional result doesn't hand out a badge. */
const RACE_WINNER_DELAY_MS = 6 * HOUR_MS

/** A pool needs at least this many members for winning it to count. */
const MIN_POOL_MEMBERS = 2

interface ScoredPrediction {
  user_id: string
  session_key: number
  points: number | null
}

interface PoolMember {
  pool_id: string
  user_id: string
  joined_at: string
}

/** Everyone tied on the highest score; nobody when that score is 0. */
function getWinners(scores: Map<string, number>): string[] {
  const best = Math.max(0, ...scores.values())
  if (best === 0) return []
  return [...scores].filter(([, points]) => points === best).map(([userId]) => userId)
}

/** The global leaderboard only lists users with a username. */
async function getRankedUserIds(admin: SupabaseClient): Promise<Set<string>> {
  const profiles = await fetchAllPages<{ id: string }>((from, to) =>
    admin.from('profiles').select('id').not('username', 'is', null).order('id').range(from, to)
  )
  return new Set(profiles.map((profile) => profile.id))
}

/**
 * Race Winner: most points of everyone over a whole weekend (sprint + race).
 * Recounted from stored points on every run; only ever written when a user's
 * count went up.
 */
export async function refreshRaceWinnerAchievements(admin: SupabaseClient, now = new Date()): Promise<void> {
  const [sessions, predictions, rankedUserIds] = await Promise.all([
    fetchAllPages<{ session_key: number; session_name: string; meeting_key: number; date_end: string }>((from, to) =>
      admin
        .from('sessions')
        .select('session_key, session_name, meeting_key, date_end')
        .in('session_name', ['Race', 'Sprint'])
        .lte('date_start', now.toISOString())
        .order('session_key')
        .range(from, to)
    ),
    fetchAllPages<ScoredPrediction>((from, to) =>
      admin
        .from('predictions')
        .select('user_id, session_key, points')
        .not('session_key', 'is', null)
        .order('id')
        .range(from, to)
    ),
    getRankedUserIds(admin),
  ])

  const meetingBySession = new Map(sessions.map((session) => [session.session_key, session.meeting_key]))
  const predictionsByMeeting = new Map<number, ScoredPrediction[]>()
  for (const prediction of predictions) {
    const meetingKey = meetingBySession.get(prediction.session_key)
    if (meetingKey === undefined) continue
    const weekend = predictionsByMeeting.get(meetingKey) ?? []
    weekend.push(prediction)
    predictionsByMeeting.set(meetingKey, weekend)
  }

  const winsByUser = new Map<string, number>()
  for (const race of sessions) {
    if (race.session_name !== 'Race') continue
    if (Date.parse(race.date_end) + RACE_WINNER_DELAY_MS > now.getTime()) continue

    const weekend = predictionsByMeeting.get(race.meeting_key) ?? []
    if (weekend.some((prediction) => prediction.points === null)) continue

    const scores = new Map<string, number>()
    for (const { user_id, points } of weekend) {
      if (rankedUserIds.has(user_id)) scores.set(user_id, (scores.get(user_id) ?? 0) + (points ?? 0))
    }
    for (const userId of getWinners(scores)) winsByUser.set(userId, (winsByUser.get(userId) ?? 0) + 1)
  }

  const progress = await getProgressByUser(admin, ['race_winner'])
  for (const [userId, wins] of winsByUser) {
    if (wins > (progress.get(`${userId}:race_winner`)?.current_value ?? 0)) {
      await awardProgress(admin, userId, 'race_winner', { setValue: wins })
    }
  }
}

export interface SeasonEndAchievementsResult {
  status: 'awarded' | 'already-awarded' | 'pending'
  reason?: string
  worldChampions?: string[]
  poolLeaders?: string[]
  photoFinishes?: string[]
}

/**
 * World Champion, Pool Leader and Photo Finish, from the final standings
 * (race points + season prediction). Only call this once the season outcome is
 * final. Runs exactly once per season, guarded by
 * `season_results.achievements_awarded_at`: recounting later would turn a
 * runner-up into the winner as soon as the real winner leaves the pool.
 */
export async function awardSeasonEndAchievements(
  admin: SupabaseClient,
  year: number,
  now = new Date()
): Promise<SeasonEndAchievementsResult> {
  const { data: marker, error: markerError } = await admin
    .from('season_results')
    .select('achievements_awarded_at')
    .eq('season_year', year)
    .maybeSingle()
  if (markerError) throw new Error(`Reading achievements_awarded_at failed: ${markerError.message}`)
  if (!marker) return { status: 'pending', reason: 'no stored season outcome' }
  if (marker.achievements_awarded_at) return { status: 'already-awarded' }

  const [outcome, sessions] = await Promise.all([getStoredSeasonOutcome(year, admin), getSeasonSessions(year)])
  const finalRace = sessions.filter((session) => session.name === 'Race').at(-1)
  if (!outcome || !finalRace) return { status: 'pending', reason: 'no season outcome or races' }
  if (sessions.some((session) => Date.parse(session.dateEnd ?? session.dateStart) > now.getTime())) {
    return { status: 'pending', reason: 'season still has sessions to run' }
  }

  const [predictions, seasonPicks, members, rankedUserIds] = await Promise.all([
    fetchAllPages<ScoredPrediction>((from, to) =>
      admin
        .from('predictions')
        .select('user_id, session_key, points, meetings!inner(year)')
        .eq('meetings.year', year)
        .order('id')
        .range(from, to)
    ),
    fetchSeasonPickRows(admin, year),
    fetchAllPages<PoolMember>((from, to) =>
      admin.from('pool_members').select('pool_id, user_id, joined_at').order('id').range(from, to)
    ),
    getRankedUserIds(admin),
  ])

  // Predictions for a cancelled session never get points, so only held sessions must be complete.
  const heldSessionKeys = new Set(sessions.map((session) => session.sessionKey))
  if (predictions.some((row) => row.points === null && heldSessionKeys.has(row.session_key))) {
    return { status: 'pending', reason: 'some predictions have no points yet' }
  }

  const totals = new Map<string, number>()
  const addPoints = (userId: string, points: number) => totals.set(userId, (totals.get(userId) ?? 0) + points)
  for (const row of predictions) addPoints(row.user_id, row.points ?? 0)
  for (const row of seasonPicks) addPoints(row.user_id, scoreSeasonPrediction(row, outcome).total)

  const worldChampions = getWinners(new Map([...totals].filter(([userId]) => rankedUserIds.has(userId))))

  const pools = new Map<string, Map<string, number>>()
  for (const member of members) {
    if (Date.parse(member.joined_at) > Date.parse(finalRace.dateStart)) continue
    const standings = pools.get(member.pool_id) ?? new Map<string, number>()
    standings.set(member.user_id, totals.get(member.user_id) ?? 0)
    pools.set(member.pool_id, standings)
  }

  // Sets: winning several pools counts once per season.
  const poolLeaders = new Set<string>()
  const photoFinishes = new Set<string>()
  for (const standings of pools.values()) {
    if (standings.size < MIN_POOL_MEMBERS) continue
    const winners = getWinners(standings)
    winners.forEach((userId) => poolLeaders.add(userId))

    const [first, second] = [...standings.values()].sort((a, b) => b - a)
    if (winners.length === 1 && first - second === 1) photoFinishes.add(winners[0])
  }

  // Claim the season first, so overlapping runs can't both hand out badges.
  const { data: claimed, error: claimError } = await admin
    .from('season_results')
    .update({ achievements_awarded_at: now.toISOString() })
    .eq('season_year', year)
    .is('achievements_awarded_at', null)
    .select('season_year')
  if (claimError) throw new Error(`Saving achievements_awarded_at failed: ${claimError.message}`)
  if (!claimed?.length) return { status: 'already-awarded' }

  for (const userId of worldChampions) await awardProgress(admin, userId, 'world_champion', { setValue: 1 })
  for (const userId of poolLeaders) await awardProgress(admin, userId, 'pool_leader', { incrementBy: 1 })
  for (const userId of photoFinishes) await awardProgress(admin, userId, 'secret_photo_finish', { setValue: 1 })

  return {
    status: 'awarded',
    worldChampions,
    poolLeaders: [...poolLeaders],
    photoFinishes: [...photoFinishes],
  }
}
