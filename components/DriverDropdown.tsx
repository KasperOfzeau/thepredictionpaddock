'use client'

import { useState, useRef, useEffect, useMemo } from 'react'
import Image from 'next/image'
import type { Driver } from '@/lib/types'

interface DriverDropdownProps {
  drivers: Driver[]
  selectedDriverId: number | null
  onSelect: (driverId: number | null) => void
  isDriverDisabled: (driverId: number) => boolean
  position: number
}

export default function DriverDropdown({
  drivers,
  selectedDriverId,
  onSelect,
  isDriverDisabled,
  position,
}: DriverDropdownProps) {
  const [isOpen, setIsOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const dropdownRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)

  const selectedDriver = drivers.find(d => d.driver_number === selectedDriverId)
  const filteredDrivers = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()

    if (!query) return drivers

    return drivers.filter((driver) => {
      const searchableValues = [
        driver.full_name,
        driver.name_acronym,
        String(driver.driver_number),
      ]

      return searchableValues.some(value => value.toLowerCase().includes(query))
    })
  }, [drivers, searchQuery])

  // Close dropdown when clicking outside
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

  useEffect(() => {
    if (!isOpen) {
      setSearchQuery('')
      return
    }

    const frameId = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus()
    })

    return () => window.cancelAnimationFrame(frameId)
  }, [isOpen])

  return (
    <div className="relative flex-1" ref={dropdownRef}>
      {/* Dropdown Button */}
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className="flex w-full items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-left text-white transition-colors hover:border-white/20 focus:border-f1-red focus:outline-none focus:ring-2 focus:ring-f1-red"
      >
        {selectedDriver ? (
          <>
            {/* Selected Driver Avatar */}
            <div className="relative h-8 w-8 shrink-0 overflow-hidden rounded-full border border-white/10 bg-white/10">
              {selectedDriver.headshot_url ? (
                <Image
                  src={selectedDriver.headshot_url}
                  alt={selectedDriver.full_name}
                  fill
                  className="object-cover"
                />
              ) : (
                <div className="flex h-full w-full items-center justify-center bg-white/10 text-xs font-bold text-white">
                  {selectedDriver.name_acronym}
                </div>
              )}
            </div>
            {/* Team Color Indicator */}
            <div
              className="w-3 h-3 rounded-full shrink-0"
              style={{ backgroundColor: `#${selectedDriver.team_colour}` }}
            />
            {/* Driver Info */}
            <span className="flex-1 truncate">
              #{selectedDriver.driver_number} {selectedDriver.full_name}
            </span>
          </>
        ) : (
          <span className="flex-1 text-white/40">Select driver...</span>
        )}
        {/* Dropdown Arrow */}
        <svg
          className={`h-5 w-5 shrink-0 text-white/40 transition-transform ${isOpen ? 'rotate-180' : ''}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {/* Dropdown Menu */}
      {isOpen && (
        <div className="absolute z-10 mt-1 max-h-60 w-full overflow-auto rounded-lg border border-white/10 bg-[#15151a] shadow-2xl shadow-black/40">
          <div className="sticky top-0 z-10 border-b border-white/10 bg-[#15151a] p-2">
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="Search by name or number..."
              aria-label={`Search driver for position ${position + 1}`}
              className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white placeholder:text-white/40 focus:border-f1-red focus:outline-none focus:ring-2 focus:ring-f1-red"
            />
          </div>

          {/* Clear Selection Option */}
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

          {/* Driver Options */}
          {filteredDrivers.map((driver) => {
            const disabled = isDriverDisabled(driver.driver_number)
            return (
              <button
                key={driver.driver_number}
                type="button"
                onClick={() => {
                  if (!disabled) {
                    onSelect(driver.driver_number)
                    setIsOpen(false)
                  }
                }}
                disabled={disabled}
                className={`flex w-full items-center gap-2 px-4 py-2 text-left text-white transition-colors ${
                  disabled
                    ? 'cursor-not-allowed opacity-40'
                    : 'cursor-pointer hover:bg-white/5'
                } ${selectedDriverId === driver.driver_number ? 'bg-f1-red/15' : ''}`}
              >
                {/* Driver Avatar */}
                <div className="relative h-8 w-8 shrink-0 overflow-hidden rounded-full border border-white/10 bg-white/10">
                  {driver.headshot_url ? (
                    <Image
                      src={driver.headshot_url}
                      alt={driver.full_name}
                      fill
                      className="object-cover"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center bg-white/10 text-xs font-bold text-white">
                      {driver.name_acronym}
                    </div>
                  )}
                </div>

                {/* Team Color Indicator */}
                <div
                  className="w-3 h-3 rounded-full shrink-0"
                  style={{ backgroundColor: `#${driver.team_colour}` }}
                />

                {/* Driver Info */}
                <div className="flex-1">
                  <div className="font-medium">
                    #{driver.driver_number} {driver.full_name}
                  </div>
                  <div className="text-xs text-white/50">{driver.team_name}</div>
                </div>

                {/* Selected Checkmark */}
                {selectedDriverId === driver.driver_number && (
                  <svg className="w-5 h-5 text-f1-red" fill="currentColor" viewBox="0 0 20 20">
                    <path
                      fillRule="evenodd"
                      d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z"
                      clipRule="evenodd"
                    />
                  </svg>
                )}
              </button>
            )
          })}

          {filteredDrivers.length === 0 && (
            <div className="px-4 py-3 text-sm text-white/50">
              No drivers found for "{searchQuery}".
            </div>
          )}
        </div>
      )}
    </div>
  )
}
