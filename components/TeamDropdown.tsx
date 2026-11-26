'use client'

import { useState, useRef, useEffect } from 'react'

export interface TeamOption {
  name: string
  colour: string
}

interface TeamDropdownProps {
  teams: TeamOption[]
  selectedTeamName: string | null
  onSelect: (teamName: string | null) => void
}

export default function TeamDropdown({
  teams,
  selectedTeamName,
  onSelect,
}: TeamDropdownProps) {
  const [isOpen, setIsOpen] = useState(false)
  const dropdownRef = useRef<HTMLDivElement>(null)

  const selectedTeam = teams.find((t) => t.name === selectedTeamName)

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false)
      }
    }

    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside)
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
    }
  }, [isOpen])

  return (
    <div className="relative flex-1 w-full min-w-0" ref={dropdownRef}>
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className="flex w-full items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-left text-white transition-colors hover:border-white/20 focus:border-f1-red focus:outline-none focus:ring-2 focus:ring-f1-red"
      >
        {selectedTeam ? (
          <>
            <div
              className="h-3 w-3 shrink-0 rounded-full border border-white/20"
              style={{ backgroundColor: `#${selectedTeam.colour}` }}
            />
            <span className="flex-1 truncate">{selectedTeam.name}</span>
          </>
        ) : (
          <span className="flex-1 text-white/40">Select team...</span>
        )}
        <svg
          className={`h-5 w-5 shrink-0 text-white/40 transition-transform ${isOpen ? 'rotate-180' : ''}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {isOpen && (
        <div className="absolute z-10 mt-1 max-h-60 w-full overflow-auto rounded-lg border border-white/10 bg-[#15151a] shadow-2xl shadow-black/40">
          <button
            type="button"
            onClick={() => {
              onSelect(null)
              setIsOpen(false)
            }}
            className="w-full px-4 py-2 text-left text-sm text-white/50 transition-colors hover:bg-white/5 hover:text-white"
          >
            Clear selection
          </button>

          {teams.map((team) => (
            <button
              key={team.name}
              type="button"
              onClick={() => {
                onSelect(team.name)
                setIsOpen(false)
              }}
              className={`flex w-full cursor-pointer items-center gap-2 px-4 py-2 text-left text-white transition-colors hover:bg-white/5 ${
                selectedTeamName === team.name ? 'bg-f1-red/15' : ''
              }`}
            >
              <div
                className="h-3 w-3 shrink-0 rounded-full border border-white/20"
                style={{ backgroundColor: `#${team.colour}` }}
              />
              <span className="flex-1 text-left font-medium">{team.name}</span>
              {selectedTeamName === team.name && (
                <svg className="w-5 h-5 text-f1-red shrink-0" fill="currentColor" viewBox="0 0 20 20">
                  <path
                    fillRule="evenodd"
                    d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z"
                    clipRule="evenodd"
                  />
                </svg>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
