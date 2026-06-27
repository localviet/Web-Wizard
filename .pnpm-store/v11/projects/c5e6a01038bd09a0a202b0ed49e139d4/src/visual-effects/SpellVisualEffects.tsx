import type { CSSProperties } from 'react'
import './SpellVisualEffects.css'

export type SpellVisualEffectKind = 'shield' | 'magic-bolt'

export type SpellVisualEffect = {
  id: string
  kind: SpellVisualEffectKind
  playerId: string
  createdAt: number
}

type SpellVisualEffectsProps = {
  effects: SpellVisualEffect[]
}

const shieldParticleIndexes = Array.from({ length: 28 }, (_, index) => index)
const boltParticleIndexes = Array.from({ length: 18 }, (_, index) => index)

function getShieldParticleStyle(index: number) {
  return {
    '--angle': `${index * (360 / shieldParticleIndexes.length)}deg`,
    '--delay': `${(index % 7) * 42}ms`,
    '--distance': `${34 + (index % 4) * 8}%`,
  } as CSSProperties
}

function getBoltParticleStyle(index: number) {
  return {
    '--x': `${12 + ((index * 19) % 76)}%`,
    '--y': `${18 + ((index * 29) % 62)}%`,
    '--delay': `${(index % 6) * 38}ms`,
    '--drift': `${index % 2 === 0 ? 1 : -1}`,
  } as CSSProperties
}

function ShieldEffect() {
  return (
    <>
      <span className="spell-vfx-shield-wash" />
      <span className="spell-vfx-shield-dome" />
      <span className="spell-vfx-shield-ring outer" />
      <span className="spell-vfx-shield-ring inner" />
      <span className="spell-vfx-shield-glyph vertical" />
      <span className="spell-vfx-shield-glyph horizontal" />
      {shieldParticleIndexes.map((index) => (
        <span
          className="spell-vfx-shield-particle"
          key={index}
          style={getShieldParticleStyle(index)}
        />
      ))}
    </>
  )
}

function MagicBoltEffect() {
  return (
    <>
      <span className="spell-vfx-bolt-flash" />
      <span className="spell-vfx-bolt-streak main" />
      <span className="spell-vfx-bolt-streak echo-one" />
      <span className="spell-vfx-bolt-streak echo-two" />
      <span className="spell-vfx-bolt-impact" />
      {boltParticleIndexes.map((index) => (
        <span
          className="spell-vfx-bolt-spark"
          key={index}
          style={getBoltParticleStyle(index)}
        />
      ))}
    </>
  )
}

export default function SpellVisualEffects({ effects }: SpellVisualEffectsProps) {
  if (effects.length === 0) {
    return null
  }

  return (
    <div className="spell-vfx-layer" aria-hidden="true">
      {effects.map((effect) => (
        <div
          className={`spell-vfx spell-vfx-${effect.kind}`}
          key={effect.id}
        >
          {effect.kind === 'shield' ? <ShieldEffect /> : <MagicBoltEffect />}
        </div>
      ))}
    </div>
  )
}
