'use client'

import { useEffect, useId, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export type ModalSize = 'sm' | 'md' | 'lg' | 'full'

const sizeClasses: Record<ModalSize, string> = {
  sm: 'max-w-sm',
  md: 'max-w-md',
  lg: 'max-w-2xl',
  full: 'max-w-[90vw]',
}

export interface ModalProps {
  /** Whether the modal is visible */
  isOpen: boolean
  /** Called when closing (overlay click, Escape, or close button) */
  onClose: () => void
  /** Optional title in the header */
  title?: ReactNode
  /** Optional description/subtitle below the title */
  description?: ReactNode
  /** Main content (forms, lists, etc.) */
  children: ReactNode
  /** Optional footer (e.g. Cancel / Submit buttons) */
  footer?: ReactNode
  /** Modal width */
  size?: ModalSize
  /** Whether to show the close (X) button in the header */
  showCloseButton?: boolean
  /** Close when clicking the overlay */
  closeOnOverlayClick?: boolean
  /** Extra class for the content box */
  className?: string
}

export default function Modal({
  isOpen,
  onClose,
  title,
  description,
  children,
  footer,
  size = 'md',
  showCloseButton = true,
  closeOnOverlayClick = true,
  className = '',
}: ModalProps) {
  const [mounted, setMounted] = useState(false)
  const titleId = useId()

  useEffect(() => {
    setMounted(true)
  }, [])

  useEffect(() => {
    if (!isOpen) return
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', handleEscape)
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', handleEscape)
      document.body.style.overflow = ''
    }
  }, [isOpen, onClose])

  if (!mounted || !isOpen) return null

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={title ? titleId : undefined}
    >
      {/* Overlay */}
      <div
        className="fixed inset-0 bg-black/60 backdrop-blur-sm motion-safe:animate-modal-fade"
        onClick={closeOnOverlayClick ? onClose : undefined}
        onKeyDown={closeOnOverlayClick ? (e) => e.key === 'Enter' && onClose() : undefined}
        aria-hidden
      />

      {/* Content */}
      <div
        className={`relative flex w-full max-h-[90vh] flex-col overflow-hidden rounded-2xl border border-white/10 bg-carbon-black text-white shadow-2xl shadow-black/50 motion-safe:animate-modal-in ${sizeClasses[size]} ${className}`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header (only when title or close button) */}
        {(title ?? description ?? showCloseButton) && (
          <div className="flex shrink-0 items-start justify-between gap-4 border-b border-white/10 px-5 py-4">
            <div className="min-w-0">
              {title != null && (
                <h2 id={titleId} className="text-lg font-semibold text-white">
                  {title}
                </h2>
              )}
              {description != null && (
                <p className="mt-0.5 text-sm text-white/55">{description}</p>
              )}
            </div>
            {showCloseButton && (
              <button
                type="button"
                onClick={onClose}
                className="shrink-0 rounded-md p-1.5 text-white/60 transition-colors hover:bg-white/10 hover:text-white"
                aria-label="Close"
              >
                <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            )}
          </div>
        )}

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-5">{children}</div>

        {/* Footer (optional) */}
        {footer != null && (
          <div className="flex shrink-0 items-center justify-end gap-3 border-t border-white/10 px-5 py-4">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body
  )
}
