import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  Hands as MediaPipeHands,
  NormalizedLandmarkList,
  Results,
} from '@mediapipe/hands'
import { io, type Socket } from 'socket.io-client'
import MatchResultModal from './MatchResultModal'
import SpellVisualEffects, {
  type SpellVisualEffect,
  type SpellVisualEffectKind,
} from './visual-effects/SpellVisualEffects'
import './App.css'

type SpellName = 'Fireball' | 'Shield' | 'Magic Bolt'

type PlayerPublicState = {
  hp: number
  shieldActive: boolean
  shieldsRemaining: number
}

type RoomState = {
  roomCode: string
  players: string[]
  maxPlayers: number
  winnerId: string | null
  matchEndedAt: number | null
  playerState: Record<string, PlayerPublicState>
}

type ServerResponse = Partial<RoomState> & {
  ok: boolean
  error?: string
  playerId?: string
}

type SpellEvent = {
  playerId?: string
  spell?: SpellName
  message: string
  createdAt: number
  damage?: number
  blocked?: boolean
  targetId?: string
}

type SpellStatus = {
  name: SpellName
  state: string
  detail: string
}

type WebRtcDescriptionPayload = {
  description: RTCSessionDescriptionInit
}

type WebRtcCandidatePayload = {
  candidate: RTCIceCandidateInit
}

type VideoPanelKind = 'local' | 'remote'

type GestureSample = {
  x: number
  y: number
  createdAt: number
}

type FireballGestureState = 'idle' | 'charging' | 'ready' | 'cast' | 'cooldown'

type HandHitbox = {
  left: number
  top: number
  width: number
  height: number
}

type MediaPipeHandsConstructor = new (config?: {
  locateFile?: (file: string, prefix?: string) => string
}) => MediaPipeHands

declare global {
  interface Window {
    Hands?: MediaPipeHandsConstructor
  }
}

const serverUrl = import.meta.env.VITE_SOCKET_URL ?? 'http://localhost:3001'
const maxShieldBlocks = 3
const startingHp = 100
const gestureCooldownMs = 1000
const gestureSampleWindowMs = 420
const FIREBALL_CIRCLE_SAMPLE_WINDOW_MS = 1400
const FIREBALL_MIN_CIRCLE_DURATION_MS = 520
const FIREBALL_RELEASE_SAMPLE_WINDOW_MS = 640
const FIREBALL_CHARGE_MS = 2500
const FIREBALL_RELEASE_WINDOW_MS = 1500
const FIREBALL_INTERRUPTION_GRACE_MS = 500
const FIREBALL_CAST_FLASH_MS = 320
const FIREBALL_COOLDOWN_MS = 3000
const palmCenterLandmarks = [0, 5, 9, 13, 17]
const mediaPipeHandsScriptId = 'mediapipe-hands-script'
let mediaPipeHandsScriptPromise: Promise<MediaPipeHandsConstructor> | null = null

function getPalmCenter(landmarks: NormalizedLandmarkList) {
  const total = palmCenterLandmarks.reduce(
    (center, landmarkIndex) => ({
      x: center.x + landmarks[landmarkIndex].x,
      y: center.y + landmarks[landmarkIndex].y,
    }),
    { x: 0, y: 0 },
  )

  return {
    x: total.x / palmCenterLandmarks.length,
    y: total.y / palmCenterLandmarks.length,
  }
}

function getHandHitbox(landmarks: NormalizedLandmarkList): HandHitbox {
  const xs = landmarks.map((landmark) => landmark.x)
  const ys = landmarks.map((landmark) => landmark.y)
  const padding = 0.035
  const left = Math.max(0, Math.min(...xs) - padding)
  const top = Math.max(0, Math.min(...ys) - padding)
  const right = Math.min(1, Math.max(...xs) + padding)
  const bottom = Math.min(1, Math.max(...ys) + padding)

  return {
    left,
    top,
    width: right - left,
    height: bottom - top,
  }
}

function getHandHitboxCenter(handBox: HandHitbox) {
  return {
    x: handBox.left + handBox.width / 2,
    y: handBox.top + handBox.height / 2,
  }
}

function getSampleDistance(a: GestureSample, b: GestureSample) {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function getNormalizedAngleDelta(delta: number) {
  if (delta > Math.PI) {
    return delta - Math.PI * 2
  }

  if (delta < -Math.PI) {
    return delta + Math.PI * 2
  }

  return delta
}

function isRoughFireballCircle(samples: GestureSample[]) {
  if (samples.length < 10) {
    return false
  }

  const firstSample = samples[0]
  const lastSample = samples[samples.length - 1]
  const elapsed = lastSample.createdAt - firstSample.createdAt

  if (elapsed < FIREBALL_MIN_CIRCLE_DURATION_MS) {
    return false
  }

  let minX = firstSample.x
  let maxX = firstSample.x
  let minY = firstSample.y
  let maxY = firstSample.y
  let pathLength = 0
  let totalX = 0
  let totalY = 0

  samples.forEach((sample, index) => {
    minX = Math.min(minX, sample.x)
    maxX = Math.max(maxX, sample.x)
    minY = Math.min(minY, sample.y)
    maxY = Math.max(maxY, sample.y)
    totalX += sample.x
    totalY += sample.y

    if (index > 0) {
      pathLength += getSampleDistance(samples[index - 1], sample)
    }
  })

  const width = maxX - minX
  const height = maxY - minY

  if (width < 0.1 || height < 0.1 || pathLength < 0.34) {
    return false
  }

  const axisRatio = width / height

  if (axisRatio < 0.45 || axisRatio > 2.25) {
    return false
  }

  const directDistance = getSampleDistance(firstSample, lastSample)

  if (directDistance > pathLength * 0.62) {
    return false
  }

  const center = {
    x: totalX / samples.length,
    y: totalY / samples.length,
  }
  let previousAngle: number | null = null
  let signedAngle = 0
  let totalAngle = 0
  let radiusTotal = 0

  samples.forEach((sample) => {
    const radius = Math.hypot(sample.x - center.x, sample.y - center.y)
    radiusTotal += radius

    if (radius < 0.025) {
      return
    }

    const angle = Math.atan2(sample.y - center.y, sample.x - center.x)

    if (previousAngle !== null) {
      const delta = getNormalizedAngleDelta(angle - previousAngle)

      if (Math.abs(delta) > 0.03) {
        signedAngle += delta
        totalAngle += Math.abs(delta)
      }
    }

    previousAngle = angle
  })

  const averageRadius = radiusTotal / samples.length

  if (averageRadius < 0.045) {
    return false
  }

  if (Math.abs(signedAngle) < Math.PI * 1.35 || totalAngle < Math.PI * 1.55) {
    return false
  }

  return Math.abs(signedAngle) / totalAngle >= 0.58
}

function isFireballReleaseSlide(samples: GestureSample[]) {
  if (samples.length < 4) {
    return false
  }

  const firstSample = samples[0]
  const lastSample = samples[samples.length - 1]
  const elapsed = lastSample.createdAt - firstSample.createdAt

  if (elapsed < 100) {
    return false
  }

  const dx = lastSample.x - firstSample.x
  const dy = lastSample.y - firstSample.y
  const upwardSpeed = -dy / elapsed

  return (
    dy <= -0.14 &&
    Math.abs(dy) > Math.abs(dx) * 1.2 &&
    upwardSpeed >= 0.00045
  )
}

function isFireballGestureLocked(state: FireballGestureState) {
  return (
    state === 'charging' ||
    state === 'ready' ||
    state === 'cast' ||
    state === 'cooldown'
  )
}

function getMediaPipeAssetUrl(file: string) {
  return `${import.meta.env.BASE_URL}mediapipe/hands/${file}`
}

function loadMediaPipeHands() {
  if (window.Hands) {
    return Promise.resolve(window.Hands)
  }

  if (!mediaPipeHandsScriptPromise) {
    mediaPipeHandsScriptPromise = new Promise((resolve, reject) => {
      const existingScript = document.getElementById(mediaPipeHandsScriptId)

      if (existingScript) {
        existingScript.addEventListener('load', () => {
          if (window.Hands) {
            resolve(window.Hands)
          } else {
            reject(new Error('MediaPipe Hands did not load.'))
          }
        })
        existingScript.addEventListener('error', () => {
          reject(new Error('Unable to load MediaPipe Hands script.'))
        })
        return
      }

      const script = document.createElement('script')
      script.id = mediaPipeHandsScriptId
      script.src = getMediaPipeAssetUrl('hands.js')
      script.async = true
      script.addEventListener('load', () => {
        if (window.Hands) {
          resolve(window.Hands)
        } else {
          reject(new Error('MediaPipe Hands did not load.'))
        }
      })
      script.addEventListener('error', () => {
        reject(new Error('Unable to load MediaPipe Hands script.'))
      })
      document.body.appendChild(script)
    })
  }

  return mediaPipeHandsScriptPromise
}

function App() {
  const [roomCode, setRoomCode] = useState('')
  const [playerId, setPlayerId] = useState('')
  const [connected, setConnected] = useState(false)
  const [roomState, setRoomState] = useState<RoomState | null>(null)
  const [statusMessage, setStatusMessage] = useState('Connecting to server...')
  const [recentEvents, setRecentEvents] = useState<SpellEvent[]>([])
  const [localStream, setLocalStream] = useState<MediaStream | null>(null)
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null)
  const [cameraSettled, setCameraSettled] = useState(false)
  const [cameraStatus, setCameraStatus] = useState('Camera starting...')
  const [videoStatus, setVideoStatus] = useState('Join a room for video.')
  const [gestureStatus, setGestureStatus] = useState('Waiting for camera.')
  const [visualEffects, setVisualEffects] = useState<SpellVisualEffect[]>([])
  const [showHandHitbox, setShowHandHitbox] = useState(false)
  const [handHitbox, setHandHitbox] = useState<HandHitbox | null>(null)
  const [fireballGestureState, setFireballGestureState] =
    useState<FireballGestureState>('idle')
  const [fireballChargeProgress, setFireballChargeProgress] = useState(0)
  const socketRef = useRef<Socket | null>(null)
  const localVideoRef = useRef<HTMLVideoElement | null>(null)
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null)
  const localStreamRef = useRef<MediaStream | null>(null)
  const remoteStreamRef = useRef<MediaStream | null>(null)
  const peerConnectionRef = useRef<RTCPeerConnection | null>(null)
  const peerRoomRef = useRef<string | null>(null)
  const peerOpponentRef = useRef<string | null>(null)
  const offerStartedRef = useRef(false)
  const roomStateRef = useRef<RoomState | null>(null)
  const playerIdRef = useRef('')
  const cameraSettledRef = useRef(false)
  const pendingOfferRef = useRef<RTCSessionDescriptionInit | null>(null)
  const pendingIceCandidatesRef = useRef<RTCIceCandidateInit[]>([])
  const handsRef = useRef<MediaPipeHands | null>(null)
  const gestureFrameRef = useRef<number | null>(null)
  const gestureBusyRef = useRef(false)
  const gestureSamplesRef = useRef<GestureSample[]>([])
  const gestureCooldownUntilRef = useRef(0)
  const gestureStatusRef = useRef(gestureStatus)
  const castSpellRef = useRef<(spell: SpellName) => void>(() => undefined)
  const fireballGestureStateRef = useRef<FireballGestureState>('idle')
  const fireballSamplesRef = useRef<GestureSample[]>([])
  const fireballChargeStartedAtRef = useRef(0)
  const fireballReadyStartedAtRef = useRef(0)
  const fireballLastSeenAtRef = useRef(0)
  const fireballMissingStartedAtRef = useRef(0)
  const fireballChargeProgressRef = useRef(0)
  const fireballChargeTimerRef = useRef<number | null>(null)
  const fireballReadyTimerRef = useRef<number | null>(null)
  const fireballCastTimerRef = useRef<number | null>(null)
  const fireballCooldownTimerRef = useRef<number | null>(null)
  const visualEffectTimersRef = useRef<number[]>([])
  const showHandHitboxRef = useRef(showHandHitbox)

  const localPlayer = playerId ? roomState?.playerState[playerId] : undefined
  const opponentId = roomState?.players.find((id) => id !== playerId)
  const opponent = opponentId ? roomState?.playerState[opponentId] : undefined
  const inRoom = Boolean(roomState)
  const roomIsFull = roomState
    ? roomState.players.length >= roomState.maxPlayers
    : false
  const shieldActive = Boolean(localPlayer?.shieldActive)
  const shieldsRemaining = localPlayer?.shieldsRemaining ?? maxShieldBlocks
  const shieldDepleted = shieldsRemaining === 0 && !shieldActive
  const matchResult =
    roomState?.winnerId && roomState.matchEndedAt
      ? roomState.winnerId === playerId
        ? 'win'
        : 'lose'
      : null
  const matchEnded = Boolean(matchResult)

  const spellStatuses: SpellStatus[] = [
    {
      name: 'Fireball',
      state: 'Ready',
      detail: 'Deals 30 damage. Blocked by active Shield.',
    },
    {
      name: 'Shield',
      state: shieldActive ? 'Active' : shieldDepleted ? 'Depleted' : 'Ready',
      detail: `${shieldsRemaining}/${maxShieldBlocks} shields remaining. Lasts 700ms.`,
    },
    {
      name: 'Magic Bolt',
      state: 'Ready',
      detail: 'Deals 5 damage and bypasses Shield.',
    },
  ]
  const fireballGestureLabel =
    fireballGestureState === 'charging'
      ? `Fireball charging: ${fireballChargeProgress}% - other gestures locked`
      : fireballGestureState === 'ready'
        ? 'Fireball ready - slide up to cast'
        : fireballGestureState === 'cast'
          ? 'Fireball cast - other gestures locked'
          : fireballGestureState === 'cooldown'
            ? 'Fireball cooldown - other gestures locked'
            : 'Fireball idle'

  const addRecentEvent = useCallback((event: SpellEvent) => {
    setRecentEvents((currentEvents) => [event, ...currentEvents].slice(0, 8))
  }, [])

  const addVisualEffect = useCallback(
    (kind: SpellVisualEffectKind, targetPlayerId?: string) => {
      if (!targetPlayerId) {
        return
      }

      const id = `${kind}-${targetPlayerId}-${Date.now()}-${Math.random()}`
      const duration = kind === 'shield' ? 1220 : 940

      setVisualEffects((currentEffects) =>
        [
          ...currentEffects,
          {
            id,
            kind,
            playerId: targetPlayerId,
            createdAt: Date.now(),
          },
        ].slice(-10),
      )

      const timerId = window.setTimeout(() => {
        setVisualEffects((currentEffects) =>
          currentEffects.filter((effect) => effect.id !== id),
        )
      }, duration)

      visualEffectTimersRef.current.push(timerId)
    },
    [],
  )

  const addVisualEffectForSpell = useCallback(
    (event: SpellEvent) => {
      if (event.spell === 'Shield') {
        if (event.message.startsWith('Shield active')) {
          addVisualEffect('shield', event.playerId)
        }

        return
      }

      if (event.spell === 'Magic Bolt') {
        addVisualEffect('magic-bolt', event.targetId ?? event.playerId)
      }
    },
    [addVisualEffect],
  )

  useEffect(() => {
    return () => {
      visualEffectTimersRef.current.forEach((timerId) => {
        window.clearTimeout(timerId)
      })
      visualEffectTimersRef.current = []
    }
  }, [])

  const castSpell = useCallback(
    (spell: SpellName) => {
      if (!roomState) {
        setStatusMessage('Create or join a room before casting.')
        return
      }

      socketRef.current?.emit('spell-cast', spell, (response: ServerResponse) => {
        if (!response.ok) {
          setStatusMessage(response.error ?? 'Spell failed.')
        }
      })
    },
    [roomState],
  )

  useEffect(() => {
    castSpellRef.current = castSpell
  }, [castSpell])

  useEffect(() => {
    gestureStatusRef.current = gestureStatus
  }, [gestureStatus])

  useEffect(() => {
    showHandHitboxRef.current = showHandHitbox
  }, [showHandHitbox])

  useEffect(() => {
    roomStateRef.current = roomState
  }, [roomState])

  useEffect(() => {
    playerIdRef.current = playerId
  }, [playerId])

  const updateGestureStatus = useCallback((nextStatus: string) => {
    if (gestureStatusRef.current !== nextStatus) {
      gestureStatusRef.current = nextStatus
      setGestureStatus(nextStatus)
    }
  }, [])

  const updateFireballGestureState = useCallback(
    (nextState: FireballGestureState) => {
      fireballGestureStateRef.current = nextState
      setFireballGestureState((currentState) =>
        currentState === nextState ? currentState : nextState,
      )
    },
    [],
  )

  const updateFireballChargeProgress = useCallback((nextProgress: number) => {
    const boundedProgress = Math.max(0, Math.min(100, Math.round(nextProgress)))

    if (fireballChargeProgressRef.current !== boundedProgress) {
      fireballChargeProgressRef.current = boundedProgress
      setFireballChargeProgress(boundedProgress)
    }
  }, [])

  const clearFireballChargeTimer = useCallback(() => {
    if (fireballChargeTimerRef.current !== null) {
      window.clearTimeout(fireballChargeTimerRef.current)
      fireballChargeTimerRef.current = null
    }
  }, [])

  const clearFireballReadyTimer = useCallback(() => {
    if (fireballReadyTimerRef.current !== null) {
      window.clearTimeout(fireballReadyTimerRef.current)
      fireballReadyTimerRef.current = null
    }
  }, [])

  const clearFireballCastTimers = useCallback(() => {
    if (fireballCastTimerRef.current !== null) {
      window.clearTimeout(fireballCastTimerRef.current)
      fireballCastTimerRef.current = null
    }

    if (fireballCooldownTimerRef.current !== null) {
      window.clearTimeout(fireballCooldownTimerRef.current)
      fireballCooldownTimerRef.current = null
    }
  }, [])

  const resetFireballGestureTracking = useCallback(() => {
    fireballChargeStartedAtRef.current = 0
    fireballReadyStartedAtRef.current = 0
    fireballLastSeenAtRef.current = 0
    fireballMissingStartedAtRef.current = 0
    fireballSamplesRef.current = []
    updateFireballChargeProgress(0)
  }, [updateFireballChargeProgress])

  const cancelFireballCharge = useCallback(
    (status?: string) => {
      clearFireballChargeTimer()
      clearFireballReadyTimer()
      resetFireballGestureTracking()
      updateFireballGestureState('idle')

      if (status) {
        updateGestureStatus(status)
      }
    },
    [
      clearFireballChargeTimer,
      clearFireballReadyTimer,
      resetFireballGestureTracking,
      updateFireballGestureState,
      updateGestureStatus,
    ],
  )

  const beginFireballReady = useCallback(() => {
    clearFireballChargeTimer()
    clearFireballReadyTimer()
    fireballReadyStartedAtRef.current = performance.now()
    fireballMissingStartedAtRef.current = 0
    fireballSamplesRef.current = []
    updateFireballChargeProgress(100)
    updateFireballGestureState('ready')
    updateGestureStatus('Fireball ready - slide up to cast.')

    fireballReadyTimerRef.current = window.setTimeout(() => {
      if (fireballGestureStateRef.current !== 'ready') {
        return
      }

      resetFireballGestureTracking()
      updateFireballGestureState('idle')
      updateGestureStatus('Fireball ready window expired.')
    }, FIREBALL_RELEASE_WINDOW_MS)
  }, [
    clearFireballChargeTimer,
    clearFireballReadyTimer,
    resetFireballGestureTracking,
    updateFireballChargeProgress,
    updateFireballGestureState,
    updateGestureStatus,
  ])

  const beginFireballCharging = useCallback(
    (sample: GestureSample) => {
      clearFireballChargeTimer()
      clearFireballReadyTimer()
      clearFireballCastTimers()
      fireballChargeStartedAtRef.current = sample.createdAt
      fireballReadyStartedAtRef.current = 0
      fireballLastSeenAtRef.current = sample.createdAt
      fireballMissingStartedAtRef.current = 0
      fireballSamplesRef.current = [sample]
      updateFireballChargeProgress(0)
      updateFireballGestureState('charging')
      updateGestureStatus('Fireball charging: 0% - other gestures locked.')

      fireballChargeTimerRef.current = window.setTimeout(() => {
        if (fireballGestureStateRef.current !== 'charging') {
          return
        }

        if (
          performance.now() - fireballLastSeenAtRef.current >
          FIREBALL_INTERRUPTION_GRACE_MS
        ) {
          resetFireballGestureTracking()
          updateFireballGestureState('idle')
          updateGestureStatus('Fireball charge interrupted.')
          return
        }

        beginFireballReady()
      }, FIREBALL_CHARGE_MS)
    },
    [
      beginFireballReady,
      clearFireballCastTimers,
      clearFireballChargeTimer,
      clearFireballReadyTimer,
      resetFireballGestureTracking,
      updateFireballChargeProgress,
      updateFireballGestureState,
      updateGestureStatus,
    ],
  )

  const beginFireballCooldown = useCallback(
    () => {
      clearFireballChargeTimer()
      clearFireballReadyTimer()
      clearFireballCastTimers()
      resetFireballGestureTracking()
      updateFireballGestureState('cast')

      fireballCastTimerRef.current = window.setTimeout(() => {
        if (fireballGestureStateRef.current === 'cast') {
          updateFireballGestureState('cooldown')
          updateGestureStatus('Fireball cooldown - other gestures locked.')

          fireballCooldownTimerRef.current = window.setTimeout(() => {
            if (fireballGestureStateRef.current === 'cooldown') {
              resetFireballGestureTracking()
              updateFireballGestureState('idle')
            }
          }, FIREBALL_COOLDOWN_MS)
        }
      }, FIREBALL_CAST_FLASH_MS)
    },
    [
      clearFireballCastTimers,
      clearFireballChargeTimer,
      clearFireballReadyTimer,
      resetFireballGestureTracking,
      updateFireballGestureState,
      updateGestureStatus,
    ],
  )

  useEffect(() => {
    return () => {
      clearFireballChargeTimer()
      clearFireballReadyTimer()
      clearFireballCastTimers()
    }
  }, [clearFireballCastTimers, clearFireballChargeTimer, clearFireballReadyTimer])

  const toggleHandHitbox = useCallback(
    (checked: boolean) => {
      showHandHitboxRef.current = checked
      setShowHandHitbox(checked)

      if (!checked) {
        setHandHitbox(null)
      }
    },
    [],
  )

  const castGestureSpell = useCallback(
    (spell: SpellName, gestureLabel: string) => {
      const now = performance.now()

      if (now < gestureCooldownUntilRef.current) {
        return false
      }

      const currentRoom = roomStateRef.current
      if (!currentRoom) {
        updateGestureStatus(`${gestureLabel} detected. Join a room to cast.`)
        return false
      }

      if (currentRoom.winnerId) {
        updateGestureStatus(`${gestureLabel} detected. Match is over.`)
        return false
      }

      if (spell === 'Shield') {
        const localState = currentRoom.playerState[playerIdRef.current]
        const noShieldCharges =
          localState &&
          localState.shieldsRemaining === 0 &&
          !localState.shieldActive

        if (noShieldCharges) {
          updateGestureStatus('Downward swipe detected. Shield depleted.')
          return false
        }
      }

      gestureCooldownUntilRef.current = now + gestureCooldownMs
      gestureSamplesRef.current = []
      updateGestureStatus(`${gestureLabel} -> ${spell}`)
      castSpellRef.current(spell)
      return true
    },
    [updateGestureStatus],
  )

  const processGestureResults = useCallback(
    (results: Results) => {
      const landmarks = results.multiHandLandmarks[0]
      const now = performance.now()

      if (!landmarks) {
        gestureSamplesRef.current = []
        setHandHitbox(null)

        if (
          fireballGestureStateRef.current === 'charging' ||
          fireballGestureStateRef.current === 'ready'
        ) {
          if (fireballMissingStartedAtRef.current === 0) {
            fireballMissingStartedAtRef.current = now
          }

          if (
            now - fireballMissingStartedAtRef.current >=
            FIREBALL_INTERRUPTION_GRACE_MS
          ) {
            cancelFireballCharge('Fireball charge interrupted.')
            return
          }

          updateGestureStatus(
            fireballGestureStateRef.current === 'ready'
              ? 'Fireball ready - slide up to cast.'
              : `Fireball charging: ${fireballChargeProgressRef.current}% - other gestures locked.`,
          )
          return
        }

        fireballSamplesRef.current = []
        updateGestureStatus('No hand detected.')
        return
      }

      const handBox = getHandHitbox(landmarks)

      if (showHandHitboxRef.current) {
        setHandHitbox(handBox)
      }

      const fireballCenter = getHandHitboxCenter(handBox)
      const fireballSample = { ...fireballCenter, createdAt: now }
      fireballLastSeenAtRef.current = now
      fireballMissingStartedAtRef.current = 0

      if (fireballGestureStateRef.current === 'charging') {
        const chargeElapsed = now - fireballChargeStartedAtRef.current
        const chargeProgress = (chargeElapsed / FIREBALL_CHARGE_MS) * 100
        const roundedProgress = Math.min(100, Math.round(chargeProgress))

        fireballSamplesRef.current = [fireballSample]
        updateFireballChargeProgress(roundedProgress)
        updateGestureStatus(
          `Fireball charging: ${roundedProgress}% - other gestures locked.`,
        )

        if (chargeElapsed >= FIREBALL_CHARGE_MS) {
          beginFireballReady()
          return
        }

        return
      }

      if (fireballGestureStateRef.current === 'ready') {
        if (now - fireballReadyStartedAtRef.current > FIREBALL_RELEASE_WINDOW_MS) {
          cancelFireballCharge('Fireball ready window expired.')
          return
        }

        const fireballSamples = [
          ...fireballSamplesRef.current.filter(
            (sample) => now - sample.createdAt <= FIREBALL_RELEASE_SAMPLE_WINDOW_MS,
          ),
          fireballSample,
        ]

        fireballSamplesRef.current = fireballSamples
        updateGestureStatus('Fireball ready - slide up to cast.')

        if (isFireballReleaseSlide(fireballSamples)) {
          const didCast = castGestureSpell('Fireball', 'Fireball release')

          if (didCast) {
            beginFireballCooldown()
          } else {
            cancelFireballCharge()
          }
        }

        return
      }

      if (fireballGestureStateRef.current === 'idle') {
        const fireballSamples = [
          ...fireballSamplesRef.current.filter(
            (sample) => now - sample.createdAt <= FIREBALL_CIRCLE_SAMPLE_WINDOW_MS,
          ),
          fireballSample,
        ]

        fireballSamplesRef.current = fireballSamples

        if (isRoughFireballCircle(fireballSamples)) {
          beginFireballCharging(fireballSample)
          return
        }
      } else {
        fireballSamplesRef.current = []
      }

      const isFireballGestureLockActive = isFireballGestureLocked(
        fireballGestureStateRef.current,
      )

      if (isFireballGestureLockActive) {
        gestureSamplesRef.current = []
        return
      }

      const center = getPalmCenter(landmarks)
      const samples = [
        ...gestureSamplesRef.current.filter(
          (sample) => now - sample.createdAt <= gestureSampleWindowMs,
        ),
        { ...center, createdAt: now },
      ]

      gestureSamplesRef.current = samples

      if (now < gestureCooldownUntilRef.current) {
        return
      }

      updateGestureStatus('Tracking hand.')

      const firstSample = samples[0]
      const elapsed = now - firstSample.createdAt

      if (elapsed < 100) {
        return
      }

      const dx = center.x - firstSample.x
      const dy = center.y - firstSample.y
      const horizontalSpeed = Math.abs(dx) / elapsed
      const downwardSpeed = dy / elapsed
      const pathLength = samples.reduce(
        (totalDistance, sample, index) =>
          index === 0
            ? totalDistance
            : totalDistance + getSampleDistance(samples[index - 1], sample),
        0,
      )
      const directDistance = getSampleDistance(firstSample, samples[samples.length - 1])
      const pathIsStraight = pathLength > 0 && directDistance / pathLength >= 0.82

      if (
        pathIsStraight &&
        Math.abs(dx) >= 0.22 &&
        Math.abs(dx) > Math.abs(dy) * 1.8 &&
        horizontalSpeed >= 0.00075
      ) {
        castGestureSpell('Magic Bolt', 'Horizontal swipe')
        return
      }

      if (
        pathIsStraight &&
        dy >= 0.2 &&
        dy > Math.abs(dx) * 1.8 &&
        downwardSpeed >= 0.00065
      ) {
        castGestureSpell('Shield', 'Downward swipe')
      }
    },
    [
      beginFireballCharging,
      beginFireballCooldown,
      beginFireballReady,
      cancelFireballCharge,
      castGestureSpell,
      updateFireballChargeProgress,
      updateGestureStatus,
    ],
  )

  useEffect(() => {
    if (!localStream) {
      queueMicrotask(() => {
        updateGestureStatus('Waiting for camera.')
      })
      return
    }

    let cancelled = false
    let hands: MediaPipeHands | null = null

    async function sendFrame() {
      const video = localVideoRef.current

      if (
        video &&
        video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
        !gestureBusyRef.current
      ) {
        gestureBusyRef.current = true

        try {
          await hands?.send({ image: video })
        } catch (error) {
          console.warn('Unable to process hand gesture frame.', error)
          updateGestureStatus('Gesture detector paused.')
        } finally {
          gestureBusyRef.current = false
        }
      }

      if (!cancelled) {
        gestureFrameRef.current = requestAnimationFrame(sendFrame)
      }
    }

    async function startGestureDetector() {
      try {
        updateGestureStatus('Loading hand detector.')
        const HandsConstructor = await loadMediaPipeHands()

        if (cancelled) {
          return
        }

        hands = new HandsConstructor({
          locateFile: getMediaPipeAssetUrl,
        })
        handsRef.current = hands
        hands.setOptions({
          selfieMode: true,
          maxNumHands: 1,
          modelComplexity: 0,
          minDetectionConfidence: 0.65,
          minTrackingConfidence: 0.55,
        })
        hands.onResults(processGestureResults)
        await hands.initialize()

        if (!cancelled) {
          updateGestureStatus('No hand detected.')
          gestureFrameRef.current = requestAnimationFrame(sendFrame)
        }
      } catch (error) {
        console.warn('Unable to initialize MediaPipe Hands.', error)
        updateGestureStatus('Gesture detector unavailable.')
      }
    }

    void startGestureDetector()

    return () => {
      cancelled = true

      if (gestureFrameRef.current !== null) {
        cancelAnimationFrame(gestureFrameRef.current)
        gestureFrameRef.current = null
      }

      handsRef.current = null
      gestureSamplesRef.current = []
      fireballSamplesRef.current = []
      gestureBusyRef.current = false
      void hands?.close()
    }
  }, [localStream, processGestureResults, updateGestureStatus])

  useEffect(() => {
    let cancelled = false

    async function startCamera() {
      if (!navigator.mediaDevices?.getUserMedia) {
        cameraSettledRef.current = true
        setCameraSettled(true)
        setCameraStatus('Camera not supported.')
        setVideoStatus('Video unavailable. Game still playable.')
        return
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: true,
        })

        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop())
          return
        }

        localStreamRef.current = stream
        setLocalStream(stream)
        setCameraStatus('Camera ready.')
      } catch (error) {
        console.warn('Unable to start local camera.', error)
        setCameraStatus('Camera unavailable.')
        setVideoStatus('Video unavailable. Game still playable.')
      } finally {
        if (!cancelled) {
          cameraSettledRef.current = true
          setCameraSettled(true)
        }
      }
    }

    void startCamera()

    return () => {
      cancelled = true
      localStreamRef.current?.getTracks().forEach((track) => track.stop())
      localStreamRef.current = null
    }
  }, [])

  useEffect(() => {
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = localStream
    }
  }, [localStream])

  useEffect(() => {
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = remoteStream
    }
  }, [remoteStream])

  const closePeerConnection = useCallback((nextStatus?: string) => {
    const peerConnection = peerConnectionRef.current

    if (peerConnection) {
      peerConnection.onicecandidate = null
      peerConnection.ontrack = null
      peerConnection.onconnectionstatechange = null
      peerConnection.oniceconnectionstatechange = null
      peerConnection.close()
    }

    peerConnectionRef.current = null
    peerRoomRef.current = null
    peerOpponentRef.current = null
    offerStartedRef.current = false
    pendingOfferRef.current = null
    pendingIceCandidatesRef.current = []
    remoteStreamRef.current?.getTracks().forEach((track) => track.stop())
    remoteStreamRef.current = null
    setRemoteStream(null)

    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = null
    }

    if (nextStatus) {
      setVideoStatus(nextStatus)
    }
  }, [])

  const createPeerConnection = useCallback(() => {
    if (typeof RTCPeerConnection === 'undefined') {
      setVideoStatus('WebRTC unavailable. Game still playable.')
      return null
    }

    const currentRoom = roomStateRef.current
    const currentPlayerId = playerIdRef.current
    const currentOpponentId = currentRoom?.players.find(
      (id) => id !== currentPlayerId,
    )

    if (!currentRoom || !currentOpponentId) {
      return null
    }

    const existingPeerConnection = peerConnectionRef.current
    if (
      existingPeerConnection &&
      peerRoomRef.current === currentRoom.roomCode &&
      peerOpponentRef.current === currentOpponentId
    ) {
      return existingPeerConnection
    }

    if (existingPeerConnection) {
      closePeerConnection()
    }

    const peerConnection = new RTCPeerConnection({
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    })

    peerConnectionRef.current = peerConnection
    peerRoomRef.current = currentRoom.roomCode
    peerOpponentRef.current = currentOpponentId

    const stream = localStreamRef.current
    if (stream) {
      stream
        .getTracks()
        .forEach((track) => peerConnection.addTrack(track, stream))
    } else {
      peerConnection.addTransceiver('video', { direction: 'recvonly' })
    }

    peerConnection.onicecandidate = (event) => {
      if (event.candidate) {
        socketRef.current?.emit(
          'webrtc-ice-candidate',
          event.candidate.toJSON(),
        )
      }
    }

    peerConnection.ontrack = (event) => {
      const [stream] = event.streams
      if (!stream) {
        return
      }

      remoteStreamRef.current = stream
      setRemoteStream(stream)
      setVideoStatus('Video connected.')
    }

    peerConnection.onconnectionstatechange = () => {
      if (peerConnection.connectionState === 'connected') {
        setVideoStatus('Video connected.')
        return
      }

      if (peerConnection.connectionState === 'connecting') {
        setVideoStatus('Connecting video...')
        return
      }

      if (peerConnection.connectionState === 'disconnected') {
        setVideoStatus('Video disconnected. Game still playable.')
        return
      }

      if (peerConnection.connectionState === 'failed') {
        setVideoStatus('Video connection failed. Game still playable.')
      }
    }

    peerConnection.oniceconnectionstatechange = () => {
      if (peerConnection.iceConnectionState === 'failed') {
        setVideoStatus('Video connection failed. Game still playable.')
      }
    }

    setVideoStatus('Connecting video...')
    return peerConnection
  }, [closePeerConnection])

  const flushPendingIceCandidates = useCallback(
    async (peerConnection: RTCPeerConnection) => {
      const pendingCandidates = pendingIceCandidatesRef.current.splice(0)

      for (const candidate of pendingCandidates) {
        await peerConnection.addIceCandidate(new RTCIceCandidate(candidate))
      }
    },
    [],
  )

  const processWebRtcOffer = useCallback(
    async (description: RTCSessionDescriptionInit) => {
      if (!cameraSettledRef.current) {
        pendingOfferRef.current = description
        setVideoStatus('Camera starting...')
        return
      }

      try {
        const peerConnection = createPeerConnection()
        if (!peerConnection) {
          return
        }

        await peerConnection.setRemoteDescription(description)
        await flushPendingIceCandidates(peerConnection)

        const answer = await peerConnection.createAnswer()
        await peerConnection.setLocalDescription(answer)

        if (peerConnection.localDescription) {
          socketRef.current?.emit('webrtc-answer', {
            sdp: peerConnection.localDescription.sdp,
            type: peerConnection.localDescription.type,
          })
        }

        setVideoStatus('Video answer sent.')
      } catch (error) {
        console.warn('Unable to answer WebRTC offer.', error)
        setVideoStatus('Video connection failed. Game still playable.')
      }
    },
    [createPeerConnection, flushPendingIceCandidates],
  )

  const processWebRtcAnswer = useCallback(
    async (description: RTCSessionDescriptionInit) => {
      const peerConnection = peerConnectionRef.current
      if (!peerConnection || peerConnection.signalingState !== 'have-local-offer') {
        return
      }

      try {
        await peerConnection.setRemoteDescription(description)
        await flushPendingIceCandidates(peerConnection)
        setVideoStatus('Video answer received.')
      } catch (error) {
        console.warn('Unable to apply WebRTC answer.', error)
        setVideoStatus('Video connection failed. Game still playable.')
      }
    },
    [flushPendingIceCandidates],
  )

  const handleWebRtcIceCandidate = useCallback(
    async (candidate: RTCIceCandidateInit) => {
      const peerConnection = peerConnectionRef.current

      if (!peerConnection || !peerConnection.remoteDescription) {
        pendingIceCandidatesRef.current.push(candidate)
        return
      }

      try {
        await peerConnection.addIceCandidate(new RTCIceCandidate(candidate))
      } catch (error) {
        console.warn('Unable to add WebRTC ICE candidate.', error)
        setVideoStatus('Video connection failed. Game still playable.')
      }
    },
    [],
  )

  const beginVideoOffer = useCallback(async () => {
    if (!cameraSettledRef.current || offerStartedRef.current) {
      return
    }

    try {
      const peerConnection = createPeerConnection()
      if (!peerConnection || peerConnection.signalingState !== 'stable') {
        return
      }

      offerStartedRef.current = true
      const offer = await peerConnection.createOffer()
      await peerConnection.setLocalDescription(offer)

      if (peerConnection.localDescription) {
        socketRef.current?.emit('webrtc-offer', {
          sdp: peerConnection.localDescription.sdp,
          type: peerConnection.localDescription.type,
        })
      }

      setVideoStatus('Video offer sent.')
    } catch (error) {
      offerStartedRef.current = false
      console.warn('Unable to start WebRTC offer.', error)
      setVideoStatus('Video connection failed. Game still playable.')
    }
  }, [createPeerConnection])

  useEffect(() => {
    if (!cameraSettled || !pendingOfferRef.current) {
      return
    }

    const pendingOffer = pendingOfferRef.current
    pendingOfferRef.current = null
    void processWebRtcOffer(pendingOffer)
  }, [cameraSettled, processWebRtcOffer])

  useEffect(() => {
    if (!roomState) {
      queueMicrotask(() => {
        closePeerConnection('Join a room for video.')
      })
      return
    }

    if (!opponentId) {
      queueMicrotask(() => {
        closePeerConnection('Waiting for opponent video.')
      })
      return
    }

    if (!cameraSettled) {
      queueMicrotask(() => {
        setVideoStatus('Camera starting...')
      })
      return
    }

    if (roomState.players[0] === playerId) {
      queueMicrotask(() => {
        void beginVideoOffer()
      })
      return
    }

    queueMicrotask(() => {
      createPeerConnection()
      setVideoStatus((currentStatus) =>
        currentStatus === 'Video connected.'
          ? currentStatus
          : 'Waiting for video offer.',
      )
    })
  }, [
    beginVideoOffer,
    cameraSettled,
    closePeerConnection,
    createPeerConnection,
    opponentId,
    playerId,
    roomState,
  ])

  useEffect(() => {
    const socket = io(serverUrl)
    socketRef.current = socket

    socket.on('connect', () => {
      setConnected(true)
      setStatusMessage('Connected. Create or join a room.')
    })

    socket.on('disconnect', () => {
      setConnected(false)
      setRoomState(null)
      setStatusMessage('Disconnected from server.')
    })

    socket.on('connected', ({ playerId: nextPlayerId }: { playerId: string }) => {
      setPlayerId(nextPlayerId)
    })

    socket.on('room-state', (nextRoomState: RoomState) => {
      setRoomState(nextRoomState)
    })

    socket.on('spell-event', (event: SpellEvent) => {
      addRecentEvent(event)
      addVisualEffectForSpell(event)
    })

    socket.on(
      'webrtc-offer',
      ({ description }: WebRtcDescriptionPayload) => {
        void processWebRtcOffer(description)
      },
    )

    socket.on(
      'webrtc-answer',
      ({ description }: WebRtcDescriptionPayload) => {
        void processWebRtcAnswer(description)
      },
    )

    socket.on(
      'webrtc-ice-candidate',
      ({ candidate }: WebRtcCandidatePayload) => {
        void handleWebRtcIceCandidate(candidate)
      },
    )

    return () => {
      closePeerConnection()
      socket.disconnect()
      socketRef.current = null
    }
  }, [
    addRecentEvent,
    addVisualEffectForSpell,
    closePeerConnection,
    handleWebRtcIceCandidate,
    processWebRtcAnswer,
    processWebRtcOffer,
  ])

  function applyRoomResponse(response: ServerResponse, successMessage: string) {
    if (!response.ok) {
      setStatusMessage(response.error ?? 'Room action failed.')
      return
    }

    if (response.playerId) {
      setPlayerId(response.playerId)
    }

    if (
      response.roomCode &&
      response.players &&
      response.maxPlayers &&
      response.winnerId !== undefined &&
      response.matchEndedAt !== undefined &&
      response.playerState
    ) {
      setRoomState({
        roomCode: response.roomCode,
        players: response.players,
        maxPlayers: response.maxPlayers,
        winnerId: response.winnerId,
        matchEndedAt: response.matchEndedAt,
        playerState: response.playerState,
      })
    }

    setStatusMessage(successMessage)
    addRecentEvent({
      message: successMessage,
      createdAt: Date.now(),
    })
  }

  function createRoom() {
    const code = roomCode.trim().toUpperCase()
    if (!code) {
      setStatusMessage('Enter a room code first.')
      return
    }

    socketRef.current?.emit('create-room', code, (response: ServerResponse) => {
      applyRoomResponse(response, `Created room ${code}.`)
    })
  }

  function joinRoom() {
    const code = roomCode.trim().toUpperCase()
    if (!code) {
      setStatusMessage('Enter a room code first.')
      return
    }

    socketRef.current?.emit('join-room', code, (response: ServerResponse) => {
      applyRoomResponse(response, `Joined room ${code}.`)
    })
  }

  function rematch() {
    socketRef.current?.emit('rematch', (response: ServerResponse) => {
      if (!response.ok) {
        setStatusMessage(response.error ?? 'Rematch failed.')
      }
    })
  }

  function leaveRoom() {
    socketRef.current?.emit('leave-room', (response: ServerResponse) => {
      if (!response.ok) {
        setStatusMessage(response.error ?? 'Leave room failed.')
        return
      }

      setRoomState(null)
      setRecentEvents([])
      setStatusMessage('Left the room.')
    })
  }

  function renderVideoFrame(kind: VideoPanelKind) {
    const isLocalVideo = kind === 'local'
    const hasVideo = isLocalVideo ? Boolean(localStream) : Boolean(remoteStream)
    const status = isLocalVideo ? cameraStatus : videoStatus
    const showHitbox = isLocalVideo && showHandHitbox && handHitbox && hasVideo

    return (
      <div
        className={`video-frame ${isLocalVideo ? 'self' : ''} ${
          hasVideo ? 'has-video' : ''
        }`}
      >
        <video
          ref={isLocalVideo ? localVideoRef : remoteVideoRef}
          autoPlay
          playsInline
          muted={isLocalVideo}
          aria-label={isLocalVideo ? 'Your webcam' : 'Opponent webcam'}
          className={hasVideo ? undefined : 'video-hidden'}
        />
        {showHitbox ? (
          <span
            className="hand-hitbox"
            style={{
              left: `${handHitbox.left * 100}%`,
              top: `${handHitbox.top * 100}%`,
              width: `${handHitbox.width * 100}%`,
              height: `${handHitbox.height * 100}%`,
            }}
          />
        ) : null}
        {!hasVideo ? (
          <div className="video-placeholder">{status}</div>
        ) : (
          <span className="video-status">{status}</span>
        )}
      </div>
    )
  }

  function renderPlayerPanel(
    label: string,
    state: PlayerPublicState | undefined,
    id: string | undefined,
    videoKind: VideoPanelKind,
  ) {
    const hp = state?.hp ?? startingHp
    const waiting = !state
    const isLocalPanel = videoKind === 'local'
    const panelVisualEffects = id
      ? visualEffects.filter((effect) => effect.playerId === id)
      : []

    return (
      <article className="player-panel">
        <SpellVisualEffects effects={panelVisualEffects} />

        <div className="player-header">
          <div>
            <h2>{label}</h2>
            <p>{id ? id.slice(0, 8) : 'Waiting for player'}</p>
          </div>
          <span className={state?.shieldActive ? 'shield-badge active' : 'shield-badge'}>
            {state?.shieldActive ? 'Shield Active' : 'No Shield'}
          </span>
        </div>

        {renderVideoFrame(videoKind)}

        <div className="health-row">
          <div className="health-label">
            <span>HP</span>
            <span>{waiting ? '--' : hp}/100</span>
          </div>
          <div className="health-track" aria-label={`${label} health`}>
            <div
              className="health-fill"
              style={{ width: `${waiting ? 0 : hp}%` }}
            />
          </div>
        </div>

        <div className="shield-meter" aria-label={`${label} shields remaining`}>
          {Array.from({ length: maxShieldBlocks }, (_, index) => (
            <span
              className={
                state && index < state.shieldsRemaining
                  ? 'shield-charge available'
                  : 'shield-charge spent'
              }
              key={index}
            />
          ))}
          <span>
            Shields: {state ? state.shieldsRemaining : '--'}/{maxShieldBlocks}
          </span>
        </div>

        {isLocalPanel ? (
          <label className="hand-hitbox-toggle">
            <span>Hand Hitbox</span>
            <input
              type="checkbox"
              role="switch"
              checked={showHandHitbox}
              onChange={(event) => toggleHandHitbox(event.target.checked)}
            />
            <span className="hitbox-switch-track" aria-hidden="true">
              <span className="hitbox-switch-thumb" />
            </span>
            <strong>{showHandHitbox ? 'ON' : 'OFF'}</strong>
          </label>
        ) : null}
      </article>
    )
  }

  return (
    <main className="app-shell">
      <header className="app-header">
        <div>
          <p className="eyebrow">Socket.IO Spell Test</p>
          <h1>Wizard 1v1</h1>
        </div>
        <div className="room-controls" aria-label="Room controls">
          <label className="room-code">
            <span>Room Code</span>
            <input
              type="text"
              value={roomCode}
              onChange={(event) => setRoomCode(event.target.value)}
              placeholder="ARCANE42"
              aria-label="Room code"
            />
          </label>
          <button type="button" onClick={createRoom} disabled={!connected}>
            Create Room
          </button>
          <button
            type="button"
            className="secondary"
            onClick={joinRoom}
            disabled={!connected}
          >
            Join Room
          </button>
        </div>
      </header>

      <section className="status-strip" aria-live="polite">
        <span className={connected ? 'connection-dot online' : 'connection-dot'} />
        <span>{statusMessage}</span>
        {roomState ? (
          <strong>
            Room {roomState.roomCode} - {roomState.players.length}/
            {roomState.maxPlayers} players
          </strong>
        ) : null}
      </section>

      <section className="arena-grid" aria-label="Player status">
        {renderPlayerPanel('You', localPlayer, playerId, 'local')}
        {renderPlayerPanel('Opponent', opponent, opponentId, 'remote')}
      </section>

      <section className="combat-panel" aria-label="Combat status">
        <div className="spell-status">
          <h2>Spell Status</h2>
          <div className="spell-actions" aria-label="Temporary spell controls">
            <button
              type="button"
              onClick={() => castSpell('Fireball')}
              disabled={!inRoom || matchEnded}
            >
              Fireball
            </button>
            <button
              type="button"
              onClick={() => castSpell('Shield')}
              disabled={!inRoom || shieldDepleted || matchEnded}
            >
              Shield
            </button>
            <button
              type="button"
              onClick={() => castSpell('Magic Bolt')}
              disabled={!inRoom || matchEnded}
            >
              Magic Bolt
            </button>
          </div>

          <div className="gesture-debug" aria-live="polite">
            <span>Gesture</span>
            <strong>{gestureStatus}</strong>
          </div>

          <div
            className={`fireball-gesture-status ${fireballGestureState}`}
            aria-live="polite"
          >
            <span className="fireball-gesture-dot" aria-hidden="true" />
            <strong>{fireballGestureLabel}</strong>
          </div>

          <div className="spell-list">
            {spellStatuses.map((spell) => (
              <article className="spell-card" key={spell.name}>
                <div>
                  <h3>{spell.name}</h3>
                  <p>{spell.detail}</p>
                </div>
                <span className="spell-state">{spell.state}</span>
              </article>
            ))}
          </div>
        </div>

        <aside className="event-log" aria-label="Recent spell events">
          <div className="event-log-header">
            <h2>Recent Events</h2>
            <span>{roomIsFull ? 'Duel ready' : 'Waiting'}</span>
          </div>
          {recentEvents.length === 0 ? (
            <p className="empty-log">No spell events yet.</p>
          ) : (
            <ul>
              {recentEvents.map((event) => (
                <li key={`${event.createdAt}-${event.message}`}>
                  <span>{event.playerId === playerId ? 'You' : 'Opponent'}</span>
                  {event.message}
                </li>
              ))}
            </ul>
          )}
        </aside>
      </section>

      {matchResult && roomState?.matchEndedAt ? (
        <MatchResultModal
          result={matchResult}
          matchEndedAt={roomState.matchEndedAt}
          onLeave={leaveRoom}
          onRematch={rematch}
        />
      ) : null}
    </main>
  )
}

export default App
