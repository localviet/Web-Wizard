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
        return
      }

      const currentRoom = roomStateRef.current
      if (!currentRoom) {
        updateGestureStatus(`${gestureLabel} detected. Join a room to cast.`)
        return
      }

      if (currentRoom.winnerId) {
        updateGestureStatus(`${gestureLabel} detected. Match is over.`)
        return
      }

      if (spell === 'Shield') {
        const localState = currentRoom.playerState[playerIdRef.current]
        const noShieldCharges =
          localState &&
          localState.shieldsRemaining === 0 &&
          !localState.shieldActive

        if (noShieldCharges) {
          updateGestureStatus('Downward swipe detected. Shield depleted.')
          return
        }
      }

      gestureCooldownUntilRef.current = now + gestureCooldownMs
      gestureSamplesRef.current = []
      updateGestureStatus(`${gestureLabel} -> ${spell}`)
      castSpellRef.current(spell)
    },
    [updateGestureStatus],
  )

  const processGestureResults = useCallback(
    (results: Results) => {
      const landmarks = results.multiHandLandmarks[0]

      if (!landmarks) {
        gestureSamplesRef.current = []
        setHandHitbox(null)
        updateGestureStatus('No hand detected.')
        return
      }

      if (showHandHitboxRef.current) {
        setHandHitbox(getHandHitbox(landmarks))
      }

      const now = performance.now()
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

      if (
        Math.abs(dx) >= 0.18 &&
        Math.abs(dx) > Math.abs(dy) * 1.45 &&
        horizontalSpeed >= 0.00055
      ) {
        castGestureSpell('Magic Bolt', 'Horizontal swipe')
        return
      }

      if (
        dy >= 0.16 &&
        dy > Math.abs(dx) * 1.3 &&
        downwardSpeed >= 0.00048
      ) {
        castGestureSpell('Shield', 'Downward swipe')
      }

      // TODO: Add a deliberate circle gesture for Fireball once swipes feel stable.
    },
    [castGestureSpell, updateGestureStatus],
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
