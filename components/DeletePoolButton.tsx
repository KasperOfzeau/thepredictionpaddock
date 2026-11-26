'use client'

import { useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { useRouter } from 'next/navigation'
import Modal from './Modal'

const supabase = createClient()

interface DeletePoolButtonProps {
  poolId: string
  poolName: string
}

export default function DeletePoolButton({ poolId, poolName }: DeletePoolButtonProps) {
  const [showConfirm, setShowConfirm] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const router = useRouter()

  const handleDelete = async () => {
    setLoading(true)
    setError(null)

    const { error: deleteError } = await supabase
      .from('pools')
      .delete()
      .eq('id', poolId)

    setLoading(false)

    if (deleteError) {
      setError(deleteError.message)
      return
    }

    // Redirect to dashboard
    router.push('/dashboard')
    router.refresh()
  }

  return (
    <>
      <button
        onClick={() => setShowConfirm(true)}
        className="rounded-full border border-f1-red/35 px-4 py-2.5 text-sm font-medium text-red-200 transition-colors hover:bg-f1-red/10 hover:text-white"
      >
        Delete pool
      </button>

      <Modal
        isOpen={showConfirm}
        onClose={() => setShowConfirm(false)}
        title="Delete pool?"
        size="md"
        footer={
          <>
            <button
              onClick={() => setShowConfirm(false)}
              disabled={loading}
              className="flex-1 rounded-full border border-white/15 px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-white/8 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              onClick={handleDelete}
              disabled={loading}
              className="flex-1 rounded-full bg-f1-red px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-f1-red-hover disabled:opacity-50"
            >
              {loading ? 'Deleting...' : 'Delete pool'}
            </button>
          </>
        }
      >
        {error && (
          <div className="mb-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300">
            {error}
          </div>
        )}

        <p className="text-sm leading-6 text-white/70">
          Are you sure you want to delete &quot;<strong className="text-white">{poolName}</strong>&quot;?
          This will remove all members, predictions, and data associated with this pool.
          <br /><br />
          <strong className="text-red-300">This action cannot be undone.</strong>
        </p>
      </Modal>
    </>
  )
}
