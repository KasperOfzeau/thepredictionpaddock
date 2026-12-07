import Link from 'next/link'

interface YearFilterProps {
  /** Selectable years, newest first. */
  years: number[]
  selectedYear: number
  basePath: string
  /** Accessible name, e.g. "Filter predictions by year". */
  label: string
}

export default function YearFilter({ years, selectedYear, basePath, label }: YearFilterProps) {
  if (years.length === 0) return null

  return (
    <nav aria-label={label} className="mb-4 flex flex-wrap gap-2">
      {years.map((year) => {
        const isSelected = year === selectedYear
        return (
          <Link
            key={year}
            href={`${basePath}?year=${year}`}
            scroll={false}
            aria-current={isSelected ? 'true' : undefined}
            className={`rounded-full border px-4 py-1.5 text-sm font-medium tabular-nums transition-colors ${
              isSelected
                ? 'border-f1-red bg-f1-red/20 text-white'
                : 'border-white/15 text-white/60 hover:bg-white/8 hover:text-white'
            }`}
          >
            {year}
          </Link>
        )
      })}
    </nav>
  )
}
