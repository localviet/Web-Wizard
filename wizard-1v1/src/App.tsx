import { useCallback, useEffect, useRef, useState } from 'react'
import { io, type Socket } from 'socket.io-client'
import MatchResultModal from './MatchResultModal'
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

const serverUrl = import.meta.env.VITE_SOCKET_URL ?? 'http://localhost:3001'
const maxShieldBlocks = 3
const startingHp = 100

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

  useEffect(() => {
    roomStateRef.current = roomState
  }, [roomState])

  useEffect(() => {
    playerIdRef.current = playerId
  }, [playerId])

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

  function castSpell(spell: SpellName) {
    if (!roomState) {
      setStatusMessage('Create or join a room before casting.')
      return
    }

    socketRef.current?.emit('spell-cast', spell, (response: ServerResponse) => {
      if (!response.ok) {
        setStatusMessage(response.error ?? 'Spell failed.')
      }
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

    return (
      <article className="player-panel">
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
