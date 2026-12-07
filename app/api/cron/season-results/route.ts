import { NextRequest, NextResponse } from 'next/server'
import { revalidateTag } from 'next/cache'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  SeasonDataIncompleteError,
  computeSeasonOutcome,
  getSeasonResultsSchedule,
  getSeasonSessions,
  getStoredSeasonResult,
  saveSeasonOutcome,
} from '@/lib/services/seasonResults'
import { awardSeasonEndAchievements } from '@/lib/services/competitionAchievements'
import { refreshSeasonPredictionPoints } from '@/lib/services/seasonScores'
import { getSeasonWinners, scoreSeasonPrediction, type SeasonOutcome } from '@/lib/seasonScoring'
import type { SeasonPrediction } from '@/lib/types'

/**
 * Computes the season's final facts from OpenF1, stores them in
 * `season_results` and scores every season prediction against them.
 *
 * Meant to run hourly from cron (Authorization: Bearer CRON_SECRET):
 * - before the final race + SEASON_RESULTS_DELAY_HOURS it does nothing;
 * - until the final race + SEASON_RESULTS_FINAL_AFTER_HOURS each run recomputes
 *   (late penalties / OpenF1 corrections); after that the outcome is final;
 * - once the outcome is final (or locked) the end-of-season achievements are
 *   handed out, exactly once per season;
 * - a locked row (`is_locked = true`, edited by hand) is never overwritten.
 *
 * Query params:
 * - `year`   season to process (default: current season; January = previous year)
 * - `dryRun=1` compute the season so far and return outcome + scores, store nothing
 * - `force=1`  recompute a final (unlocked) outcome anyway, accepting data gaps
 *              (they're listed in `outcome.warnings`)
 */

export const maxDuration = 60

const LEADERBOARD_TAG = 'global-leaderboard'

function defaultSeasonYear(now = new Date()): number {
  // January still belongs to the season that just ended.
  return now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear()
}

function summarize(outcome: SeasonOutcome) {
  const winners = getSeasonWinners(outcome)
  const name = (driverNumber: number) => outcome.drivers[String(driverNumber)]?.acronym ?? `#${driverNumber}`
  const stat = (driverNumber: number) =>
    outcome.driverStats.find((entry) => entry.driverNumber === driverNumber)

  return {
    sessions: outcome.sessionCount,
    minStarts: outcome.minStarts,
    driversTop3: winners.driversTop3.map(name),
    constructorsTop3: winners.constructorsTop3,
    fastestPitStop: outcome.fastestPitStops.map(
      (stop) => `${stop.teamName} ${stop.stopDuration}s (${name(stop.driverNumber)}, ${stop.location}, lap ${stop.lap ?? '?'})`
    ),
    mostDnfs: winners.mostDnfs.map((n) => `${name(n)} (${stat(n)?.dnfs})`),
    fewestDnfs: winners.fewestDnfs.map((n) => `${name(n)} (${stat(n)?.dnfs})`),
    mostOvertakes: winners.mostOvertakes.map((n) => `${name(n)} (${stat(n)?.overtakes})`),
    fewestOvertakes: winners.fewestOvertakes.map((n) => `${name(n)} (${stat(n)?.overtakes})`),
    safetyCars: winners.safetyCars,
    warnings: outcome.warnings,
  }
}

async function previewScores(admin: SupabaseClient, year: number, outcome: SeasonOutcome) {
  const { data: rows, error } = await admin.from('season_predictions').select('*').eq('season_year', year)
  if (error) throw new Error(`Fetching season predictions failed: ${error.message}`)

  const predictions = (rows ?? []) as SeasonPrediction[]
  const usernameById = new Map<string, string>()
  if (predictions.length > 0) {
    const { data: profiles } = await admin
      .from('profiles')
      .select('id, username')
      .in('id', predictions.map((prediction) => prediction.user_id))
    for (const profile of profiles ?? []) {
      if (profile.username) usernameById.set(profile.id, profile.username)
    }
  }

  return predictions
    .map((prediction) => {
      const score = scoreSeasonPrediction(prediction, outcome)
      return {
        user: usernameById.get(prediction.user_id) ?? prediction.user_id,
        total: score.total,
        storedPoints: prediction.points,
        points: Object.fromEntries(Object.values(score.items).map((entry) => [entry.key, entry.points])),
      }
    })
    .sort((a, b) => b.total - a.total)
}

/** Never throws: a problem with achievements must not block the season points. Retried on the next run. */
async function awardAchievements(admin: SupabaseClient, year: number) {
  try {
    return await awardSeasonEndAchievements(admin, year)
  } catch (error) {
    console.error('[cron/season-results] achievements:', error)
    return { status: 'error', error: error instanceof Error ? error.message : 'Unknown error' }
  }
}

function expireLeaderboard() {
  revalidateTag(LEADERBOARD_TAG, { expire: 0 })
}

export async function GET(request: NextRequest) {
  const authHeader = request.headers.get('authorization')
  const expected = `Bearer ${process.env.CRON_SECRET}`
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const params = request.nextUrl.searchParams
  const requestedYear = Number(params.get('year'))
  const year = Number.isInteger(requestedYear) && requestedYear >= 2023 ? requestedYear : defaultSeasonYear()
  const dryRun = params.get('dryRun') === '1'
  const force = params.get('force') === '1'

  try {
    const admin = createAdminClient()

    if (dryRun) {
      const outcome = await computeSeasonOutcome(year, { preview: true })
      return NextResponse.json({
        status: 'dry-run',
        year,
        summary: summarize(outcome),
        scores: await previewScores(admin, year, outcome),
        outcome,
      })
    }

    const stored = await getStoredSeasonResult(year, admin)
    if (stored?.isLocked) {
      const updatedPredictions = await refreshSeasonPredictionPoints(admin, year, { outcome: stored.outcome })
      if (updatedPredictions > 0) expireLeaderboard()
      return NextResponse.json({
        status: 'locked',
        year,
        updatedPredictions,
        achievements: await awardAchievements(admin, year),
      })
    }

    const sessions = await getSeasonSessions(year)
    const schedule = getSeasonResultsSchedule(sessions)
    if (!schedule) {
      return NextResponse.json({ status: 'no-races', year })
    }

    const now = Date.now()
    if (now < schedule.availableAt.getTime()) {
      return NextResponse.json({
        status: 'season-not-finished',
        year,
        resultsAvailableAfter: schedule.availableAt.toISOString(),
      })
    }

    if (stored && !force && Date.parse(stored.computedAt) >= schedule.finalAt.getTime()) {
      const updatedPredictions = await refreshSeasonPredictionPoints(admin, year, { outcome: stored.outcome })
      if (updatedPredictions > 0) expireLeaderboard()
      return NextResponse.json({
        status: 'final',
        year,
        computedAt: stored.computedAt,
        updatedPredictions,
        achievements: await awardAchievements(admin, year),
      })
    }

    // force=1 is the manual escape hatch: also accept data gaps (listed in outcome.warnings).
    const outcome = await computeSeasonOutcome(year, { sessions, allowIncomplete: force })
    await saveSeasonOutcome(admin, outcome)
    const updatedPredictions = await refreshSeasonPredictionPoints(admin, year, { outcome })
    expireLeaderboard()

    const isFinal = now >= schedule.finalAt.getTime()
    return NextResponse.json({
      status: 'stored',
      year,
      isFinal,
      achievements: isFinal ? await awardAchievements(admin, year) : undefined,
      summary: summarize(outcome),
      updatedPredictions,
    })
  } catch (error) {
    if (error instanceof SeasonDataIncompleteError) {
      return NextResponse.json({ status: 'incomplete', year, error: error.message }, { status: 503 })
    }
    console.error('[cron/season-results]', error)
    return NextResponse.json(
      { status: 'error', year, error: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    )
  }
}
