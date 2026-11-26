'use client'

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import Image from 'next/image'
import type { Driver, SeasonPrediction } from '@/lib/types'
import { getDriversForMeeting } from '@/lib/services/predictions'
import {
  SEASON_MAX_POINTS,
  SEASON_POINTS,
  getSeasonWinners,
  hasAnySeasonPick,
  normalizeTeamKey,
  scoreSeasonPrediction,
  type SeasonOutcome,
  type SeasonScoreItem,
  type SeasonScoreStatus,
} from '@/lib/seasonScoring'
import Modal from './Modal'

interface SeasonPredictionViewModalProps {
  isOpen: boolean
  onClose: () => void
  seasonPrediction: SeasonPrediction
  seasonYear: number
  /** Stored end-of-season facts; null until the season has been scored. */
  outcome?: SeasonOutcome | null
  /** Username of the owner when viewing someone else's prediction. */
  ownerName?: string | null
}

interface DriverInfo {
  fullName: string
  acronym: string
  teamName: string
  teamColour: string
  headshotUrl: string | null
}

const STATUS_ACCENT: Record<Exclude<SeasonScoreStatus, 'no-pick'>, string> = {
  exact: 'border-l-4 border-l-emerald-400',
  partial: 'border-l-4 border-l-amber-400',
  miss: 'border-l-4 border-l-red-400',
}

const STATUS_TEXT: Record<Exclude<SeasonScoreStatus, 'no-pick'>, string> = {
  exact: 'text-emerald-300',
  partial: 'text-amber-300',
  miss: 'text-red-300',
}

function colourToCss(colour: string | null | undefined): string {
  if (!colour) return '#94a3b8'
  return colour.startsWith('#') ? colour : `#${colour}`
}

/** OpenF1 surnames come in capitals ("Max VERSTAPPEN"). */
function formatDriverName(name: string): string {
  return name.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (_, separator: string, letter: string) => separator + letter.toUpperCase())
}

function listNames(names: string[]): string {
  if (names.length <= 2) return names.join(', ')
  return `${names.slice(0, 2).join(', ')} +${names.length - 2}`
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`
}

function Section({
  title,
  maxPoints,
  rule,
  items,
  children,
}: {
  title: string
  /** Most points this category can earn. */
  maxPoints: number
  /** Short explanation of how the points are earned. */
  rule: string
  items?: (SeasonScoreItem | undefined)[]
  children: ReactNode
}) {
  const scored = items?.filter((entry): entry is SeasonScoreItem => !!entry) ?? []
  const subtotal = scored.reduce((sum, entry) => sum + entry.points, 0)

  return (
    <section>
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-[11px] uppercase tracking-[0.24em] text-white/45">{title}</h3>
        {scored.length > 0 && (
          <span className="shrink-0 text-xs tabular-nums text-white/45">
            <span className="font-semibold text-white">{subtotal}</span>/{maxPoints} pts
          </span>
        )}
      </div>
      <p className="mb-2 mt-0.5 text-xs text-white/40">{rule}</p>
      <ul className="space-y-2">{children}</ul>
    </section>
  )
}

const P = SEASON_POINTS
const CHAMPIONSHIP_RULE = `${P.championshipExact} pts per exact position, ${P.championshipInTop3} if they finish in the top 3 elsewhere`
const CHOICE_RULE = `${P.category} pts per correct pick`
const SAFETY_CAR_RULE = `${P.safetyCarMax} pts if exact, ${P.safetyCarPenaltyPerDiff} less per safety car off`

function PickRow({
  label,
  item,
  actual,
  children,
}: {
  label: string
  item?: SeasonScoreItem
  actual?: string | null
  children: ReactNode
}) {
  const status = item && item.status !== 'no-pick' ? item.status : null
  // Once scored every row gets a 4px accent (neutral for "no pick") so the content stays aligned.
  const accent = status ? STATUS_ACCENT[status] : item ? 'border-l-4 border-l-white/10' : ''

  return (
    <li className={`flex items-center gap-3 rounded-xl border border-white/10 bg-black/20 px-3 py-2.5 ${accent}`}>
      <span className="w-12 shrink-0 text-[10px] font-extrabold uppercase tracking-[0.18em] text-white/50">
        {label}
      </span>
      <div className="min-w-0 flex-1">
        {children}
        {actual && <p className="mt-1 truncate text-xs text-white/50">{actual}</p>}
      </div>
      {item && status && (
        <span
          className={`shrink-0 rounded-full bg-white/5 px-2 py-0.5 text-xs font-semibold tabular-nums ring-1 ring-white/10 ${STATUS_TEXT[status]}`}
        >
          {item.points > 0 ? `+${item.points}` : '0'}
        </span>
      )}
    </li>
  )
}

function NoPick() {
  return <p className="text-sm text-white/40">No pick</p>
}

function DriverPick({
  driverNumber,
  driver,
  loading,
  showTeam,
}: {
  driverNumber: number | null
  driver: DriverInfo | undefined
  loading: boolean
  showTeam: boolean
}) {
  if (driverNumber == null) return <NoPick />

  if (!driver && loading) {
    return (
      <div className="flex items-center gap-2.5" aria-hidden>
        <span className="h-8 w-8 shrink-0 animate-pulse rounded-full bg-white/10" />
        <span className="h-3 w-28 animate-pulse rounded bg-white/10" />
      </div>
    )
  }

  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <span
        className="h-8 w-8 shrink-0 overflow-hidden rounded-full border-2 bg-white/10"
        style={{ borderColor: colourToCss(driver?.teamColour) }}
      >
        {driver?.headshotUrl ? (
          <Image
            src={driver.headshotUrl}
            alt=""
            width={32}
            height={32}
            className="h-full w-full object-cover object-top"
          />
        ) : (
          <span className="flex h-full w-full items-center justify-center text-[10px] font-bold text-white">
            {driver?.acronym ?? driverNumber}
          </span>
        )}
      </span>
      <div className="min-w-0">
        <p className="truncate text-sm font-medium text-white">{driver?.fullName ?? `#${driverNumber}`}</p>
        {showTeam && driver?.teamName && <p className="truncate text-xs text-white/45">{driver.teamName}</p>}
      </div>
    </div>
  )
}

function TeamPick({ teamName, colour }: { teamName: string | null; colour: string | null }) {
  if (!teamName) return <NoPick />
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <span className="h-8 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: colourToCss(colour) }} />
      <p className="truncate text-sm font-medium text-white">{teamName}</p>
    </div>
  )
}

export default function SeasonPredictionViewModal({
  isOpen,
  onClose,
  seasonPrediction,
  seasonYear,
  outcome = null,
  ownerName = null,
}: SeasonPredictionViewModalProps) {
  const [roster, setRoster] = useState<Driver[] | null>(null)

  const pickedDrivers = [
    seasonPrediction.drivers_1st,
    seasonPrediction.drivers_2nd,
    seasonPrediction.drivers_3rd,
    seasonPrediction.most_dnfs_driver,
    seasonPrediction.fewest_dnfs_driver,
    seasonPrediction.most_overtakes_driver,
    seasonPrediction.fewest_overtakes_driver,
  ].filter((driverNumber): driverNumber is number => driverNumber != null)
  // The season outcome carries every driver that raced; only fall back to the
  // current roster before results exist (or for a pick that never raced).
  const needsRoster = !outcome || pickedDrivers.some((driverNumber) => !outcome.drivers[String(driverNumber)])
  const rosterLoading = needsRoster && roster === null

  useEffect(() => {
    if (!isOpen || !needsRoster || roster !== null) return
    let cancelled = false
    getDriversForMeeting('latest')
      .then((list) => {
        if (!cancelled) setRoster(list)
      })
      .catch(() => {
        if (!cancelled) setRoster([])
      })
    return () => {
      cancelled = true
    }
  }, [isOpen, needsRoster, roster])

  const driverLookup = useMemo(() => {
    const map = new Map<number, DriverInfo>()
    for (const driver of roster ?? []) {
      map.set(driver.driver_number, {
        fullName: formatDriverName(driver.full_name),
        acronym: driver.name_acronym,
        teamName: driver.team_name,
        teamColour: driver.team_colour,
        headshotUrl: driver.headshot_url,
      })
    }
    for (const [driverNumber, driver] of Object.entries(outcome?.drivers ?? {})) {
      map.set(Number(driverNumber), { ...driver, fullName: formatDriverName(driver.fullName) })
    }
    return map
  }, [roster, outcome])

  const teamColour = (teamName: string | null): string | null => {
    const key = normalizeTeamKey(teamName)
    if (!key) return null
    const fromOutcome = outcome?.teams[key]?.colour
    if (fromOutcome) return fromOutcome
    return roster?.find((driver) => normalizeTeamKey(driver.team_name) === key)?.team_colour ?? null
  }

  const score = useMemo(
    () => (outcome ? scoreSeasonPrediction(seasonPrediction, outcome) : null),
    [seasonPrediction, outcome]
  )
  const winners = useMemo(() => (outcome ? getSeasonWinners(outcome) : null), [outcome])

  const driverName = (driverNumber: number) => driverLookup.get(driverNumber)?.fullName ?? `#${driverNumber}`
  const statOf = (driverNumber: number) =>
    outcome?.driverStats.find((stat) => stat.driverNumber === driverNumber)

  const extremesLabel = (driverNumbers: number[] | undefined, field: 'dnfs' | 'overtakes', unit: string) => {
    if (!driverNumbers || driverNumbers.length === 0) return null
    const value = statOf(driverNumbers[0])?.[field] ?? 0
    return `Actual: ${listNames(driverNumbers.map(driverName))} · ${plural(value, unit)}`
  }

  const fastestLabel = () => {
    if (!outcome || outcome.fastestPitStops.length === 0) return null
    const [first] = outcome.fastestPitStops
    const teams = Array.from(new Set(outcome.fastestPitStops.map((stop) => stop.teamName)))
    const detail =
      outcome.fastestPitStops.length === 1
        ? ` (${driverName(first.driverNumber)}, ${first.location})`
        : ''
    return `Actual: ${listNames(teams)} · ${first.stopDuration.toFixed(1)}s${detail}`
  }

  const correctPicks = score ? Object.values(score.items).filter((entry) => entry.points > 0).length : 0
  const totalPicks = score ? Object.keys(score.items).length : 0

  const renderDriver = (driverNumber: number | null) => (
    <DriverPick
      driverNumber={driverNumber}
      driver={driverNumber != null ? driverLookup.get(driverNumber) : undefined}
      loading={rosterLoading}
      showTeam={!outcome}
    />
  )

  const championshipDriverKeys = ['drivers_1st', 'drivers_2nd', 'drivers_3rd'] as const
  const championshipTeamKeys = ['constructors_1st', 'constructors_2nd', 'constructors_3rd'] as const

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={`Season prediction ${seasonYear}`}
      description={ownerName ? `@${ownerName}'s picks` : 'Your picks for the season'}
      size="md"
    >
      {!hasAnySeasonPick(seasonPrediction) ? (
        <p className="rounded-xl border border-white/10 bg-black/20 p-6 text-center text-sm text-white/55">
          No season predictions saved yet.
        </p>
      ) : (
        <div className="space-y-6">
          {score ? (
            <div className="flex items-end justify-between gap-4 rounded-xl border border-white/10 bg-black/20 px-4 py-3">
              <div>
                <p className="text-[10px] uppercase tracking-[0.16em] text-white/45">Season points</p>
                <p className="mt-1 text-3xl font-semibold tabular-nums text-white">
                  {score.total}
                  <span className="ml-1 text-base font-medium text-white/40">/ {SEASON_MAX_POINTS}</span>
                </p>
              </div>
              <p className="text-right text-xs text-white/45">
                {correctPicks} of {totalPicks} picks scored
              </p>
            </div>
          ) : (
            <div className="flex items-start gap-3 rounded-xl border border-white/10 bg-black/20 px-4 py-3 text-sm text-white/60">
              <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-f1-red" aria-hidden />
              <p>Points are awarded after the final race of the season.</p>
            </div>
          )}

          <Section title="Drivers' championship" maxPoints={3 * P.championshipExact} rule={CHAMPIONSHIP_RULE} items={championshipDriverKeys.map((key) => score?.items[key])}>
            {championshipDriverKeys.map((key, index) => {
              const actual = winners?.driversTop3[index]
              return (
                <PickRow
                  key={key}
                  label={`P${index + 1}`}
                  item={score?.items[key]}
                  actual={actual != null ? `Actual: ${driverName(actual)}` : null}
                >
                  {renderDriver(seasonPrediction[key])}
                </PickRow>
              )
            })}
          </Section>

          <Section
            title="Constructors' championship"
            maxPoints={3 * P.championshipExact}
            rule={CHAMPIONSHIP_RULE}
            items={championshipTeamKeys.map((key) => score?.items[key])}
          >
            {championshipTeamKeys.map((key, index) => {
              const actual = winners?.constructorsTop3[index]
              return (
                <PickRow
                  key={key}
                  label={`P${index + 1}`}
                  item={score?.items[key]}
                  actual={actual ? `Actual: ${actual}` : null}
                >
                  <TeamPick teamName={seasonPrediction[key]} colour={teamColour(seasonPrediction[key])} />
                </PickRow>
              )
            })}
          </Section>

          <Section title="Fastest pit stop" maxPoints={P.category} rule={`${P.category} pts if your team has the season's shortest stop`} items={[score?.items.fastest_pitstop_team]}>
            <PickRow label="Team" item={score?.items.fastest_pitstop_team} actual={fastestLabel()}>
              <TeamPick
                teamName={seasonPrediction.fastest_pitstop_team}
                colour={teamColour(seasonPrediction.fastest_pitstop_team)}
              />
            </PickRow>
          </Section>

          <Section title="DNFs" maxPoints={2 * P.category} rule={CHOICE_RULE} items={[score?.items.most_dnfs_driver, score?.items.fewest_dnfs_driver]}>
            <PickRow
              label="Most"
              item={score?.items.most_dnfs_driver}
              actual={extremesLabel(winners?.mostDnfs, 'dnfs', 'DNF')}
            >
              {renderDriver(seasonPrediction.most_dnfs_driver)}
            </PickRow>
            <PickRow
              label="Fewest"
              item={score?.items.fewest_dnfs_driver}
              actual={extremesLabel(winners?.fewestDnfs, 'dnfs', 'DNF')}
            >
              {renderDriver(seasonPrediction.fewest_dnfs_driver)}
            </PickRow>
          </Section>

          <Section
            title="Overtakes"
            maxPoints={2 * P.category}
            rule={CHOICE_RULE}
            items={[score?.items.most_overtakes_driver, score?.items.fewest_overtakes_driver]}
          >
            <PickRow
              label="Most"
              item={score?.items.most_overtakes_driver}
              actual={extremesLabel(winners?.mostOvertakes, 'overtakes', 'overtake')}
            >
              {renderDriver(seasonPrediction.most_overtakes_driver)}
            </PickRow>
            <PickRow
              label="Fewest"
              item={score?.items.fewest_overtakes_driver}
              actual={extremesLabel(winners?.fewestOvertakes, 'overtakes', 'overtake')}
            >
              {renderDriver(seasonPrediction.fewest_overtakes_driver)}
            </PickRow>
          </Section>

          <Section title="Safety cars" maxPoints={P.safetyCarMax} rule={SAFETY_CAR_RULE} items={[score?.items.safety_car_count]}>
            <PickRow
              label="Total"
              item={score?.items.safety_car_count}
              actual={winners ? `Actual: ${plural(winners.safetyCars, 'safety car')}` : null}
            >
              {seasonPrediction.safety_car_count != null ? (
                <p className="text-sm font-medium text-white">
                  <span className="text-lg font-semibold tabular-nums">{seasonPrediction.safety_car_count}</span>{' '}
                  <span className="text-white/60">
                    {seasonPrediction.safety_car_count === 1 ? 'safety car' : 'safety cars'}
                  </span>
                </p>
              ) : (
                <NoPick />
              )}
            </PickRow>
          </Section>

          {outcome && (
            <p className="text-xs leading-5 text-white/40">
              Based on OpenF1 data from {plural(outcome.sessionCount.races, 'Grand Prix', 'Grands Prix')} and{' '}
              {plural(outcome.sessionCount.sprints, 'sprint')}. Most/fewest only counts drivers who started at least{' '}
              {outcome.minStarts} sessions; tied drivers all count.
            </p>
          )}
        </div>
      )}
    </Modal>
  )
}
