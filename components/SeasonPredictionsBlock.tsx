'use client'

import { useState, useEffect } from 'react'
import Modal from './Modal'
import type { Driver } from '@/lib/types'
import { getDriversForMeeting, getTeamsFromDrivers, type TeamFromDrivers } from '@/lib/services/predictions'
import { getSeasonPrediction, saveSeasonPrediction } from '@/lib/services/seasonPredictions'
import DriverDropdown from './DriverDropdown'
import TeamDropdown from './TeamDropdown'

interface SeasonPredictionsBlockProps {
  show: boolean
  /** False until there is driver data for `seasonYear`; the button is disabled until then. */
  isOpen: boolean
  /**
   * The upcoming season this form saves to. Must match the season whose first
   * race weekend decides whether the block is shown, so a January visit can't
   * overwrite the season that just ended (and has been scored).
   */
  seasonYear: number
}

const secondaryButtonClassName =
  'rounded-full border border-white/15 px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-white/8 disabled:cursor-not-allowed disabled:opacity-50'
const primaryButtonClassName =
  'rounded-full bg-f1-red px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-f1-red-hover disabled:cursor-not-allowed disabled:opacity-50'
const errorAlertClassName = 'mb-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300'

export default function SeasonPredictionsBlock({ show, isOpen, seasonYear }: SeasonPredictionsBlockProps) {
  const [popupOpen, setPopupOpen] = useState(false)
  const [drivers, setDrivers] = useState<Driver[]>([])
  const [teams, setTeams] = useState<TeamFromDrivers[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saveSuccess, setSaveSuccess] = useState(false)
  const [hasExistingPrediction, setHasExistingPrediction] = useState(false)

  // Constructors' championship
  const [constructorsFirst, setConstructorsFirst] = useState('')
  const [constructorsSecond, setConstructorsSecond] = useState('')
  const [constructorsThird, setConstructorsThird] = useState('')
  // Fastest pit stop
  const [fastestPitstopTeam, setFastestPitstopTeam] = useState('')
  // Drivers' championship (driver_number)
  const [driversFirst, setDriversFirst] = useState<number | null>(null)
  const [driversSecond, setDriversSecond] = useState<number | null>(null)
  const [driversThird, setDriversThird] = useState<number | null>(null)
  // DNFs
  const [mostDnfs, setMostDnfs] = useState<number | null>(null)
  const [fewestDnfs, setFewestDnfs] = useState<number | null>(null)
  // Safety cars
  const [safetyCarCount, setSafetyCarCount] = useState<string>('')
  // Overtakes
  const [mostOvertakes, setMostOvertakes] = useState<number | null>(null)
  const [fewestOvertakes, setFewestOvertakes] = useState<number | null>(null)

  // Check if user already has a season prediction (for button label)
  useEffect(() => {
    if (!show) return
    let cancelled = false
    getSeasonPrediction(seasonYear).then((existing) => {
      if (!cancelled) setHasExistingPrediction(!!existing)
    })
    return () => { cancelled = true }
  }, [show, seasonYear])

  useEffect(() => {
    if (!popupOpen) return
    let cancelled = false
    setLoadError(null)
    setSaveError(null)
    setSaveSuccess(false)
    setLoading(true)
    Promise.all([getDriversForMeeting('latest'), getSeasonPrediction(seasonYear)])
      .then(([driversData, existing]) => {
        if (cancelled) return
        setDrivers(driversData)
        setTeams(getTeamsFromDrivers(driversData))
        if (existing) {
          setHasExistingPrediction(true)
          setConstructorsFirst(existing.constructors_1st ?? '')
          setConstructorsSecond(existing.constructors_2nd ?? '')
          setConstructorsThird(existing.constructors_3rd ?? '')
          setFastestPitstopTeam(existing.fastest_pitstop_team ?? '')
          setDriversFirst(existing.drivers_1st ?? null)
          setDriversSecond(existing.drivers_2nd ?? null)
          setDriversThird(existing.drivers_3rd ?? null)
          setMostDnfs(existing.most_dnfs_driver ?? null)
          setFewestDnfs(existing.fewest_dnfs_driver ?? null)
          setSafetyCarCount(
            existing.safety_car_count != null ? String(existing.safety_car_count) : ''
          )
          setMostOvertakes(existing.most_overtakes_driver ?? null)
          setFewestOvertakes(existing.fewest_overtakes_driver ?? null)
        }
      })
      .catch(() => {
        if (!cancelled) setLoadError('Failed to load drivers and teams. Please try again.')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [popupOpen, seasonYear])

  if (!show) return null

  return (
    <>
      <div className="bg-white/5 rounded-xl border border-white/10 p-6">
        <h3 className="text-2xl font-semibold text-white mb-2">Season prediction ({seasonYear})</h3>
        <p className="text-white/70 text-sm mb-4">
          Make your prediction for the season before the first race weekend starts.
        </p>
        <button
          type="button"
          onClick={() => setPopupOpen(true)}
          disabled={!isOpen}
          className={`border-2 px-4 py-2 rounded-full text-sm font-medium transition-colors ${
            isOpen
              ? 'border-f1-red text-white hover:bg-f1-red/20'
              : 'border-white/30 text-white/60 cursor-not-allowed opacity-70'
          }`}
        >
          {!isOpen
            ? 'Driver data not available yet'
            : hasExistingPrediction ? 'Edit season prediction' : 'Make season predictions'}
        </button>
      </div>

      <Modal
        isOpen={popupOpen}
        onClose={() => setPopupOpen(false)}
        title="Season predictions"
        description={`Season ${seasonYear} — all fields are optional.`}
        size="lg"
        className="max-h-[90vh]"
        footer={
          saveSuccess ? (
            <div className="flex gap-3 w-full justify-end">
              <button
                type="button"
                onClick={() => {
                  setPopupOpen(false)
                  setSaveSuccess(false)
                }}
                className={primaryButtonClassName}
              >
                Close
              </button>
            </div>
          ) : (
          <div className="flex gap-3 w-full justify-end">
            <button
              type="button"
              onClick={() => setPopupOpen(false)}
              disabled={saving}
              className={secondaryButtonClassName}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={async () => {
                setSaveError(null)
                setSaving(true)
                const result = await saveSeasonPrediction(seasonYear, {
                  constructorsFirst,
                  constructorsSecond,
                  constructorsThird,
                  fastestPitstopTeam,
                  driversFirst,
                  driversSecond,
                  driversThird,
                  mostDnfs,
                  fewestDnfs,
                  safetyCarCount:
                  safetyCarCount === ''
                    ? null
                    : (() => {
                        const n = parseInt(safetyCarCount, 10)
                        return Number.isNaN(n) ? null : n
                      })(),
                  mostOvertakes,
                  fewestOvertakes,
                })
                setSaving(false)
                if (result.success) {
                  setHasExistingPrediction(true)
                  setSaveSuccess(true)
                } else {
                  setSaveError(result.error ?? 'Failed to save')
                }
              }}
              className={primaryButtonClassName}
            >
              {saving ? 'Saving...' : 'Save predictions'}
            </button>
          </div>
          )
        }
      >
        {saveSuccess ? (
          <div className="py-6 px-2 text-center">
            <div className="inline-block max-w-md rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-6 py-5 text-left">
              <p className="font-medium text-emerald-300">Your season predictions have been saved!</p>
              <p className="mt-2 text-sm text-white/70">
                At the end of the season you can view the results and see how many points you scored.
                You can edit your predictions until the season starts.
              </p>
            </div>
          </div>
        ) : (
          <>
        {loadError && (
          <div className={errorAlertClassName}>
            {loadError}
          </div>
        )}
        {saveError && (
          <div className={errorAlertClassName}>
            {saveError}
          </div>
        )}

        {loading && (
          <div className="flex justify-center items-center py-12">
            <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-f1-red" />
          </div>
        )}

        {!loading && (
        <div className="space-y-6">
          {/* Constructors' championship */}
          <section>
            <h4 className="mb-3 border-b border-white/10 pb-2 text-[11px] font-semibold uppercase tracking-[0.24em] text-white/45">
              Constructors&apos; championship
            </h4>
            <div className="space-y-3">
              <div className="w-full">
                <label className="mb-1.5 block text-sm font-medium text-white/70">
                  Which team wins the constructors&apos; championship?
                </label>
                <TeamDropdown
                  teams={teams}
                  selectedTeamName={constructorsFirst || null}
                  onSelect={(name) => setConstructorsFirst(name ?? '')}
                />
              </div>
              <div className="w-full">
                <label className="mb-1.5 block text-sm font-medium text-white/70">
                  Which team finishes second in the constructors&apos; championship?
                </label>
                <TeamDropdown
                  teams={teams}
                  selectedTeamName={constructorsSecond || null}
                  onSelect={(name) => setConstructorsSecond(name ?? '')}
                />
              </div>
              <div className="w-full">
                <label className="mb-1.5 block text-sm font-medium text-white/70">
                  Which team finishes third in the constructors&apos; championship?
                </label>
                <TeamDropdown
                  teams={teams}
                  selectedTeamName={constructorsThird || null}
                  onSelect={(name) => setConstructorsThird(name ?? '')}
                />
              </div>
            </div>
          </section>

          {/* Drivers' championship */}
          <section>
            <h4 className="mb-3 border-b border-white/10 pb-2 text-[11px] font-semibold uppercase tracking-[0.24em] text-white/45">
              Drivers&apos; championship
            </h4>
            <div className="space-y-3">
              <div className="w-full">
                <label className="mb-1.5 block text-sm font-medium text-white/70">
                  Which driver wins the drivers&apos; championship?
                </label>
                <DriverDropdown
                  drivers={drivers}
                  selectedDriverId={driversFirst}
                  onSelect={setDriversFirst}
                  isDriverDisabled={() => false}
                  position={0}
                />
              </div>
              <div className="w-full">
                <label className="mb-1.5 block text-sm font-medium text-white/70">
                  Which driver finishes second in the drivers&apos; championship?
                </label>
                <DriverDropdown
                  drivers={drivers}
                  selectedDriverId={driversSecond}
                  onSelect={setDriversSecond}
                  isDriverDisabled={() => false}
                  position={1}
                />
              </div>
              <div className="w-full">
                <label className="mb-1.5 block text-sm font-medium text-white/70">
                  Which driver finishes third in the drivers&apos; championship?
                </label>
                <DriverDropdown
                  drivers={drivers}
                  selectedDriverId={driversThird}
                  onSelect={setDriversThird}
                  isDriverDisabled={() => false}
                  position={2}
                />
              </div>
            </div>
          </section>

            {/* Fastest pit stop */}
            <section>
            <h4 className="mb-3 border-b border-white/10 pb-2 text-[11px] font-semibold uppercase tracking-[0.24em] text-white/45">
              Pit stops
            </h4>
            <div className="w-full">
              <label className="mb-1.5 block text-sm font-medium text-white/70">
                Which team has the fastest pit stop of the season?
              </label>
              <TeamDropdown
                teams={teams}
                selectedTeamName={fastestPitstopTeam || null}
                onSelect={(name) => setFastestPitstopTeam(name ?? '')}
              />
            </div>
          </section>

          {/* DNFs */}
          <section>
            <h4 className="mb-3 border-b border-white/10 pb-2 text-[11px] font-semibold uppercase tracking-[0.24em] text-white/45">
              DNFs (Did not finish)
            </h4>
            <div className="space-y-3">
              <div className="w-full">
                <label className="mb-1.5 block text-sm font-medium text-white/70">
                  Which driver has the most DNFs this season?
                </label>
                <DriverDropdown
                  drivers={drivers}
                  selectedDriverId={mostDnfs}
                  onSelect={setMostDnfs}
                  isDriverDisabled={() => false}
                  position={0}
                />
              </div>
              <div className="w-full">
                <label className="mb-1.5 block text-sm font-medium text-white/70">
                  Which driver has the fewest DNFs?
                </label>
                <DriverDropdown
                  drivers={drivers}
                  selectedDriverId={fewestDnfs}
                  onSelect={setFewestDnfs}
                  isDriverDisabled={() => false}
                  position={1}
                />
              </div>
            </div>
          </section>

          {/* Safety cars */}
          <section>
            <h4 className="mb-3 border-b border-white/10 pb-2 text-[11px] font-semibold uppercase tracking-[0.24em] text-white/45">
              Safety cars
            </h4>
            <div>
              <label className="mb-1.5 block text-sm font-medium text-white/70">
                How many safety cars will be deployed this season?
              </label>
              <input
                type="number"
                min={0}
                max={99}
                value={safetyCarCount}
                onChange={(e) => setSafetyCarCount(e.target.value)}
                placeholder="e.g. 25"
                className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2.5 text-white placeholder:text-white/40 focus:border-f1-red focus:outline-none focus:ring-2 focus:ring-f1-red"
              />
            </div>
          </section>

          {/* Overtakes */}
          <section>
            <h4 className="mb-3 border-b border-white/10 pb-2 text-[11px] font-semibold uppercase tracking-[0.24em] text-white/45">
              Overtakes
            </h4>
            <div className="space-y-3">
              <div className="w-full">
                <label className="mb-1.5 block text-sm font-medium text-white/70">
                  Who makes the most overtakes?
                </label>
                <DriverDropdown
                  drivers={drivers}
                  selectedDriverId={mostOvertakes}
                  onSelect={setMostOvertakes}
                  isDriverDisabled={() => false}
                  position={0}
                />
              </div>
              <div className="w-full">
                <label className="mb-1.5 block text-sm font-medium text-white/70">
                  Who makes the fewest overtakes?
                </label>
                <DriverDropdown
                  drivers={drivers}
                  selectedDriverId={fewestOvertakes}
                  onSelect={setFewestOvertakes}
                  isDriverDisabled={() => false}
                  position={1}
                />
              </div>
            </div>
          </section>
        </div>
        )}
          </>
        )}
      </Modal>
    </>
  )
}
