import { useEffect, useState } from 'react'

type MatchResultModalProps = {
  result: 'win' | 'lose'
  matchEndedAt: number
  onLeave: () => void
  onRematch: () => void
}

const rematchLockMs = 5000

function MatchResultModal({
  result,
  matchEndedAt,
  onLeave,
  onRematch,
}: MatchResultModalProps) {
  const [now, setNow] = useState(matchEndedAt)
  const remainingMs = Math.max(0, rematchLockMs - (now - matchEndedAt))
  const remainingSeconds = Math.ceil(remainingMs / 1000)
  const rematchLocked = remainingMs > 0

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(Date.now())
    }, 250)

    return () => {
      window.clearInterval(timer)
    }
  }, [])

  return (
    <div className="result-backdrop" role="presentation">
      <section
        className="result-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="match-result-title"
      >
        <p className="eyebrow">Match Result</p>
        <h2 id="match-result-title">
          {result === 'win' ? 'You win' : 'You lose'}
        </h2>
        <p>
          {result === 'win'
            ? 'Your opponent has been defeated.'
            : 'Your HP reached zero.'}
        </p>

        <div className="result-actions">
          <button type="button" onClick={onRematch} disabled={rematchLocked}>
            {rematchLocked ? `Rematch in ${remainingSeconds}s` : 'Rematch'}
          </button>
          <button type="button" className="secondary" onClick={onLeave}>
            Leave
          </button>
        </div>
      </section>
    </div>
  )
}

export default MatchResultModal
