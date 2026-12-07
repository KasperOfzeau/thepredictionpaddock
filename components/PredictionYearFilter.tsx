import Link from 'next/link'

interface PredictionYearFilterProps {
  /** Years with predictions, newest first. */
  years: number[]
  selectedYear: number
  basePath: string
}

export default function PredictionYearFilter({ years, selectedYear, basePath }: PredictionYearFilterProps) {
  if (years.length === 0) return null

  return (
    <nav aria-label="Filter predictions by year" className="mb-4 flex flex-wrap gap-2">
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
