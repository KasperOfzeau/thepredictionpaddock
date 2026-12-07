import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllPages } from '@/lib/supabase/fetchAllPages'
import { sendPushToUser } from '@/lib/services/pushNotifications'
import { getAchievement, tierForValue, type Achievement } from '@/lib/achievements/catalog'
import type { Prediction, Session, UserAchievementProgress } from '@/lib/types'
import type { MatchedAchievements } from '@/lib/services/scoring'

/**
 * All of a user's achievement progress rows, keyed by achievement id. Used
 * to render both the full achievements page and the public profile's
 * "trophy cabinet" — the caller decides which client to pass (the regular
 * server client for a user reading their own rows, the admin client for
 * rendering someone else's public profile, since user_achievement_progress
 * only grants self-select via RLS).
 */
export async function getAchievementProgressMapForUser(
  client: SupabaseClient,
  userId: string
): Promise<Map<string, UserAchievementProgress>> {
  const { data } = await client
    .from('user_achievement_progress')
    .select('*')
    .eq('user_id', userId)

  return new Map((data ?? []).map((row: UserAchievementProgress) => [row.achievement_id, row]))
}

interface ProgressRow {
  user_id: string
  achievement_id: string
  current_value: number
  current_tier: number
}

export interface AwardResult {
  currentValue: number
  currentTier: number
  tierJustUnlocked: number | null
}

/**
 * Single choke point for "did this cross a new tier". Always call with the
 * admin/service-role client: user_achievement_progress has no insert/update
 * policy for the authenticated role, by design (see the migration).
 *
 * Pass exactly one of `incrementBy` (running counters, e.g. total points) or
 * `setValue` (authoritative absolute values, e.g. "predictions made so far",
 * a live streak length that can also go down). Either way the underlying
 * write is a single atomic upsert (see the two SQL functions in the
 * migration) — never a read-then-write from here.
 */
export async function awardProgress(
  admin: SupabaseClient,
  userId: string,
  achievementId: string,
  opts: { incrementBy?: number; setValue?: number }
): Promise<AwardResult | null> {
  const achievement = getAchievement(achievementId)
  if (!achievement) return null

  const usingSetValue = opts.setValue !== undefined
  const rpcName = usingSetValue ? 'set_achievement_progress' : 'increment_achievement_progress'
  const params = usingSetValue
    ? { p_user_id: userId, p_achievement_id: achievementId, p_value: opts.setValue }
    : { p_user_id: userId, p_achievement_id: achievementId, p_delta: opts.incrementBy ?? 1 }

  const { data: row, error } = await admin.rpc(rpcName, params).single<ProgressRow>()

  if (error || !row) {
    console.error(`Error updating achievement progress for "${achievementId}":`, error)
    return null
  }

  const newTier = tierForValue(achievement, row.current_value)
  let tierJustUnlocked: number | null = null

  if (newTier > row.current_tier) {
    const { data: updated } = await admin
      .from('user_achievement_progress')
      .update({ current_tier: newTier, unlocked_at: new Date().toISOString() })
      .eq('user_id', userId)
      .eq('achievement_id', achievementId)
      .lt('current_tier', newTier)
      .select('current_tier')
      .maybeSingle()

    if (updated) {
      tierJustUnlocked = newTier
      await notifyAchievementUnlocked(admin, userId, achievement, newTier)
    }
  }

  return { currentValue: row.current_value, currentTier: newTier, tierJustUnlocked }
}

async function notifyAchievementUnlocked(
  admin: SupabaseClient,
  userId: string,
  achievement: Achievement,
  tier: number
): Promise<void> {
  const tierInfo = achievement.tiers.find((t) => t.tier === tier)
  const title = achievement.tiers.length > 1 && tierInfo
    ? `Achievement unlocked: ${achievement.label} (${tierInfo.label})`
    : `Achievement unlocked: ${achievement.label}`

  const { error } = await admin.from('notifications').insert({
    user_id: userId,
    type: 'achievement_unlocked',
    title,
    message: achievement.description,
    link: '/achievements',
    read: false,
    metadata: { achievement_id: achievement.id, tier },
  })

  if (error) {
    console.error('Error inserting achievement notification:', error)
  }

  await sendPushToUser(userId, {
    title,
    body: achievement.description,
    url: '/achievements',
  })
}

function getTop10(prediction: Pick<Prediction,
  'position_1' | 'position_2' | 'position_3' | 'position_4' | 'position_5' |
  'position_6' | 'position_7' | 'position_8' | 'position_9' | 'position_10'
>): number[] {
  return [
    prediction.position_1, prediction.position_2, prediction.position_3, prediction.position_4,
    prediction.position_5, prediction.position_6, prediction.position_7, prediction.position_8,
    prediction.position_9, prediction.position_10,
  ]
}

/**
 * Fired once, server-side, right where scoring.ts learns a prediction's
 * result just became final (the existing no-op guard there means this is
 * never called twice for an unchanged points value).
 */
export async function handlePointsFinalized(
  admin: SupabaseClient,
  prediction: Prediction,
  resultOrder: number[],
  points: number,
  matched: MatchedAchievements
): Promise<void> {
  const userId = prediction.user_id
  const previousPoints = prediction.points ?? 0
  const delta = points - previousPoints

  const tasks: Promise<unknown>[] = []

  if (delta !== 0) {
    tasks.push(awardProgress(admin, userId, 'points_collector', { incrementBy: delta }))
  }
  if (points === 0) {
    tasks.push(awardProgress(admin, userId, 'secret_bono', { setValue: 1 }))
  }
  if (points >= 30) {
    tasks.push(awardProgress(admin, userId, 'big_haul', { setValue: 1 }))
  }
  if (points === 50) {
    tasks.push(awardProgress(admin, userId, 'perfect_ten', { setValue: 1 }))
  }
  if (matched.polePerfect) {
    tasks.push(awardProgress(admin, userId, 'pole_prophet', { incrementBy: 1 }))
  }
  if (matched.podiumPerfect) {
    tasks.push(awardProgress(admin, userId, 'podium_perfect', { incrementBy: 1 }))
  }
  if (matched.fullGrid) {
    tasks.push(awardProgress(admin, userId, 'full_grid', { incrementBy: 1 }))
  }
  if (matched.lastPointExact) {
    tasks.push(awardProgress(admin, userId, 'last_point', { incrementBy: 1 }))
  }

  await Promise.all(tasks)
}

/**
 * Fired after a pool_members insert (own join, or accepting an invite).
 */
export async function handlePoolJoined(admin: SupabaseClient, userId: string): Promise<void> {
  const { count } = await admin
    .from('pool_members')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)

  await awardProgress(admin, userId, 'on_the_grid', { setValue: count ?? 0 })
}

/**
 * Fired after a pool_members insert, for the pool's owner (Team Principal
 * tracks the owner's pool, not the joining user).
 */
export async function handlePoolMemberAdded(admin: SupabaseClient, poolId: string): Promise<void> {
  const { data: pool } = await admin
    .from('pools')
    .select('created_by')
    .eq('id', poolId)
    .maybeSingle()

  if (!pool) return

  const { count } = await admin
    .from('pool_members')
    .select('id', { count: 'exact', head: true })
    .eq('pool_id', poolId)
    .neq('user_id', pool.created_by)

  await awardProgress(admin, pool.created_by, 'team_principal', { setValue: count ?? 0 })
}

/** Stored progress for the given achievements, keyed by `${userId}:${achievementId}`. */
export async function getProgressByUser(
  admin: SupabaseClient,
  achievementIds: string[]
): Promise<Map<string, ProgressRow>> {
  const rows = await fetchAllPages<ProgressRow>((from, to) =>
    admin
      .from('user_achievement_progress')
      .select('user_id, achievement_id, current_value, current_tier')
      .in('achievement_id', achievementIds)
      .order('user_id')
      .order('achievement_id')
      .range(from, to)
  )
  return new Map(rows.map((row) => [`${row.user_id}:${row.achievement_id}`, row]))
}

/** Missing a session after a streak of at least this many earns the secret DNF. */
const DNF_STREAK = 10
/** Years with fewer stored races than this are incomplete history, not a season. */
const MIN_SEASON_RACES = 10

/**
 * Iron Man (current streak), the secret DNF (missed one after a streak of 10)
 * and Season Ticket (a full season) for every user with predictions. Races and
 * sprints both count, and streaks carry over between seasons.
 *
 * Runs from cron, because there is no user action to hook into when someone
 * misses a session. A session counts once it has been scored, so upcoming and
 * cancelled sessions are never seen as missed.
 */
export async function refreshRaceStreakAchievements(admin: SupabaseClient, now = new Date()): Promise<void> {
  const ironMan = getAchievement('iron_man')
  if (!ironMan) return

  const [startedSessions, predictions, progress, { data: upcomingMeetings, error: upcomingError }] = await Promise.all([
    fetchAllPages<Pick<Session, 'session_key' | 'session_name' | 'year'>>((from, to) =>
      admin
        .from('sessions')
        .select('session_key, session_name, year')
        .in('session_name', ['Race', 'Sprint'])
        .lte('date_start', now.toISOString())
        .order('date_start')
        .order('session_key')
        .range(from, to)
    ),
    fetchAllPages<{ user_id: string; session_key: number; points: number | null }>((from, to) =>
      admin
        .from('predictions')
        .select('user_id, session_key, points')
        .not('session_key', 'is', null)
        .order('id')
        .range(from, to)
    ),
    getProgressByUser(admin, ['iron_man', 'season_ticket', 'secret_dnf']),
    admin.from('meetings').select('year').gte('date_end', now.toISOString()),
  ])
  if (upcomingError) throw new Error(upcomingError.message)

  const scoredKeys = new Set(predictions.filter((p) => p.points !== null).map((p) => p.session_key))
  const sessions = startedSessions.filter((session) => scoredKeys.has(session.session_key))

  // A season is complete when no weekend is left and its last session has been scored.
  const yearsWithUpcomingMeetings = new Set((upcomingMeetings ?? []).map((meeting) => meeting.year as number))
  const completedSeasons = Array.from(new Set(sessions.map((session) => session.year)))
    .filter((year) => {
      const lastStarted = startedSessions.filter((session) => session.year === year).at(-1)
      return !yearsWithUpcomingMeetings.has(year) && !!lastStarted && scoredKeys.has(lastStarted.session_key)
    })
    .map((year) => sessions.filter((session) => session.year === year))
    .filter((season) => season.filter((session) => session.session_name === 'Race').length >= MIN_SEASON_RACES)

  const predictedByUser = new Map<string, Set<number>>()
  for (const prediction of predictions) {
    const predicted = predictedByUser.get(prediction.user_id) ?? new Set<number>()
    predicted.add(prediction.session_key)
    predictedByUser.set(prediction.user_id, predicted)
  }

  for (const [userId, predicted] of predictedByUser) {
    let streak = 0
    let bestStreak = 0
    let missedAfterStreak = false
    for (const session of sessions) {
      if (predicted.has(session.session_key)) {
        streak += 1
        bestStreak = Math.max(bestStreak, streak)
      } else {
        if (streak >= DNF_STREAK) missedAfterStreak = true
        streak = 0
      }
    }

    // A tier once reached stays, even if the streak broke before it was awarded:
    // unlock it with the best streak first, then store the current one.
    const stored = progress.get(`${userId}:iron_man`)
    const missesTier = tierForValue(ironMan, bestStreak) > (stored?.current_tier ?? 0)
    if (missesTier && bestStreak > streak) {
      await awardProgress(admin, userId, 'iron_man', { setValue: bestStreak })
    }
    if (missesTier || streak !== (stored?.current_value ?? 0)) {
      await awardProgress(admin, userId, 'iron_man', { setValue: streak })
    }

    if (missedAfterStreak && !progress.get(`${userId}:secret_dnf`)?.current_tier) {
      await awardProgress(admin, userId, 'secret_dnf', { setValue: 1 })
    }

    const hasFullSeason = completedSeasons.some((season) =>
      season.every((session) => predicted.has(session.session_key))
    )
    if (hasFullSeason && !progress.get(`${userId}:season_ticket`)?.current_tier) {
      await awardProgress(admin, userId, 'season_ticket', { setValue: 1 })
    }
  }
}

async function handleDejaVu(
  admin: SupabaseClient,
  userId: string,
  session: Pick<Session, 'date_start'>,
  prediction: Prediction
): Promise<void> {
  const { data: priorSession } = await admin
    .from('sessions')
    .select('session_key')
    .eq('session_name', 'Race')
    .lt('date_start', session.date_start)
    .order('date_start', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (!priorSession) return

  const { data: priorPrediction } = await admin
    .from('predictions')
    .select('position_1,position_2,position_3,position_4,position_5,position_6,position_7,position_8,position_9,position_10')
    .eq('user_id', userId)
    .eq('session_key', priorSession.session_key)
    .maybeSingle()

  if (!priorPrediction) return

  const current = getTop10(prediction)
  const prior = getTop10(priorPrediction)
  if (current.every((driver, i) => driver === prior[i])) {
    await awardProgress(admin, userId, 'secret_deja_vu', { setValue: 1 })
  }
}

async function handleLateBraker(
  admin: SupabaseClient,
  userId: string,
  session: Pick<Session, 'date_start'>
): Promise<void> {
  const msUntilLock = new Date(session.date_start).getTime() - Date.now()
  if (msUntilLock >= 0 && msUntilLock <= 5 * 60 * 1000) {
    await awardProgress(admin, userId, 'secret_late_braker', { setValue: 1 })
  }
}

async function handleBoxBox(admin: SupabaseClient, userId: string, sessionKey: number): Promise<void> {
  const { data, error } = await admin
    .rpc('increment_prediction_edit_count', { p_user_id: userId, p_session_key: sessionKey })
    .single<{ edit_count: number }>()

  if (error || !data) return
  if (data.edit_count >= 10) {
    await awardProgress(admin, userId, 'secret_box_box', { setValue: 1 })
  }
}

/**
 * Fired after a predictions upsert. Does its own targeted, indexed reads to
 * determine actual progress rather than trusting anything the client sent —
 * the caller only needs to tell us which session was just saved.
 */
export async function handlePredictionSaved(
  admin: SupabaseClient,
  userId: string,
  sessionKey: number,
  isEdit: boolean
): Promise<void> {
  const { data: session } = await admin
    .from('sessions')
    .select('session_key, session_name, date_start, year')
    .eq('session_key', sessionKey)
    .maybeSingle<Pick<Session, 'session_key' | 'session_name' | 'date_start' | 'year'>>()

  if (!session) return

  const { data: prediction } = await admin
    .from('predictions')
    .select('*')
    .eq('user_id', userId)
    .eq('session_key', sessionKey)
    .maybeSingle<Prediction>()

  if (!prediction) return

  const { count: totalPredictions } = await admin
    .from('predictions')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
  await awardProgress(admin, userId, 'lights_out', { setValue: totalPredictions ?? 0 })

  const tasks: Promise<unknown>[] = [handleLateBraker(admin, userId, session)]

  if (session.session_name === 'Race') {
    tasks.push(handleDejaVu(admin, userId, session, prediction))
  }
  if (isEdit) {
    tasks.push(handleBoxBox(admin, userId, sessionKey))
  }

  await Promise.all(tasks)
}
