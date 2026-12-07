import type { Metadata } from 'next'
import { cache } from 'react'
import { redirect, notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import InviteUserButton from '@/components/InviteUserButton'
import PoolMembersList from '@/components/PoolMembersList'
import DeletePoolButton from '@/components/DeletePoolButton'
import Nav from '@/components/Nav'
import YearFilter from '@/components/YearFilter'
import {
  getGlobalSeasonPointsByUser,
  getLeaderboardSeasons,
  selectLeaderboardSeason,
  type LeaderboardSeason,
} from '@/lib/services/leaderboard'

interface PageProps {
  params: Promise<{ id: string }>
  searchParams: Promise<{ year?: string | string[] }>
}

/** Same rule as the Pool Leader achievement: in the pool before the season's last race. */
function wasMemberInSeason(member: { joined_at: string }, season: LeaderboardSeason): boolean {
  return season.finalRaceStart !== null && Date.parse(member.joined_at) <= Date.parse(season.finalRaceStart)
}

const getPoolById = cache(async (id: string) => {
  const supabase = await createClient()
  const { data: pool } = await supabase
    .from('pools')
    .select('*')
    .eq('id', id)
    .single()
  return pool
})

export async function generateMetadata({ params }: Pick<PageProps, 'params'>): Promise<Metadata> {
  const { id } = await params
  const pool = await getPoolById(id)

  return {
    title: pool?.name || 'Pool Details',
  }
}

export default async function PoolDetailPage({ params, searchParams }: PageProps) {
  const [{ id }, { year: requestedYear }] = await Promise.all([params, searchParams])
  const supabase = await createClient()
  const [{ data: { user }, error: userError }, pool] = await Promise.all([
    supabase.auth.getUser(),
    getPoolById(id),
  ])

  if (userError || !user) {
    redirect('/login')
  }

  if (!pool) {
    notFound()
  }

  // Fetch members
  const { data: membersRaw, error: membersError } = await supabase
    .from('pool_members')
    .select(`
      id,
      pool_id,
      user_id,
      role,
      joined_at,
      profiles (
        id,
        username,
        full_name,
        avatar_url,
        avatar_decoration_id
      )
    `)
    .eq('pool_id', id)
    .order('joined_at', { ascending: true })

  // Normalize: Supabase returns nested relations as arrays; PoolMembersList expects single object
  const members = membersRaw?.map((m) => ({
    id: m.id,
    pool_id: m.pool_id,
    user_id: m.user_id,
    role: m.role,
    joined_at: m.joined_at,
    profiles: Array.isArray(m.profiles) ? m.profiles[0] : m.profiles,
  })).filter((m) => m.profiles != null) ?? []

  // Check if current user is admin
  const currentMember = members?.find(m => m.user_id === user.id)
  const isAdmin = currentMember?.role === 'admin'

  // Past seasons only show up when the pool already had members back then.
  const allSeasons = await getLeaderboardSeasons()
  const seasons = allSeasons.filter(
    (season, index) => index === 0 || members.some((member) => wasMemberInSeason(member, season))
  )
  const season = selectLeaderboardSeason(seasons, requestedYear)
  const isCurrentSeason = season === seasons[0]
  const seasonMembers = isCurrentSeason
    ? members
    : members.filter((member) => wasMemberInSeason(member, season))

  // Same cached source as the global leaderboard, so pool and leaderboard scores always match.
  const globalPointsByUser = members.length > 0 ? await getGlobalSeasonPointsByUser(season.year) : {}
  const seasonPointsByUser = Object.fromEntries(
    seasonMembers.map((m) => [m.user_id, globalPointsByUser[m.user_id] ?? 0])
  )

  const membersSortedByScore = [...seasonMembers].sort((a, b) => {
    const ptsA = seasonPointsByUser[a.user_id] ?? 0
    const ptsB = seasonPointsByUser[b.user_id] ?? 0
    return ptsB - ptsA
  })

  return (
    <div className="min-h-screen bg-carbon-black text-white">
      <Nav />

      <main>
        <section className="mx-auto flex max-w-6xl flex-col gap-6 px-6 py-10 sm:py-12">
          <div className="rounded-[1.75rem] border border-white/10 bg-white/5 p-6 backdrop-blur-md sm:p-8">
            <div className="flex flex-col gap-6 lg:flex-row lg:items-start lg:justify-between">
              <div className="flex-1 space-y-4">
                <div className="space-y-3">
                  <h1 className="text-4xl font-semibold leading-tight sm:text-5xl">{pool.name}</h1>
                  {pool.description && (
                    <p className="max-w-3xl text-base text-white/70 sm:text-lg">{pool.description}</p>
                  )}
                </div>
                <div className="flex flex-wrap gap-3 text-sm text-white/60">
                  <div className="rounded-full border border-white/10 bg-white/6 px-4 py-2">
                    Created {new Date(pool.created_at).toLocaleDateString('en-US')}
                  </div>
                  <div className="rounded-full border border-white/10 bg-white/6 px-4 py-2">
                    {members.length} member{members.length === 1 ? '' : 's'}
                  </div>
                </div>
              </div>
              {isAdmin && (
                <div className="flex flex-wrap gap-3">
                  <InviteUserButton poolId={pool.id} />
                  <DeletePoolButton poolId={pool.id} poolName={pool.name} />
                </div>
              )}
            </div>
          </div>

          {membersError && (
            <div className="rounded-2xl border border-f1-red/30 bg-f1-red/10 px-4 py-3 text-sm text-red-100">
              Error loading members: {membersError.message}
            </div>
          )}

          {!currentMember && !membersError && (
            <div className="rounded-2xl border border-amber-400/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-100">
              You are not a member of this pool.
            </div>
          )}

          <div className="rounded-[1.75rem] border border-white/10 bg-white/5 p-6 backdrop-blur-md sm:p-8">
            <div className="mb-6">
              <div>
                <p className="text-xs uppercase tracking-[0.24em] text-white/45">Championship standings</p>
                <h2 className="mt-2 text-2xl font-semibold text-white">Members</h2>
              </div>
            </div>
            <YearFilter
              label="Filter standings by season"
              years={seasons.map(({ year }) => year)}
              selectedYear={season.year}
              basePath={`/pools/${pool.id}`}
            />
            <PoolMembersList
              members={membersSortedByScore}
              isAdmin={isAdmin && isCurrentSeason}
              poolId={pool.id}
              currentUserId={user.id}
              seasonPointsByUser={seasonPointsByUser}
            />
          </div>
        </section>
      </main>
    </div>
  )
}
