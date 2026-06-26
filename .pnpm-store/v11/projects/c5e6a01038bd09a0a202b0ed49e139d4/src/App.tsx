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
  const socketRef = useRef<Socket | null>(null)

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

    return () => {
      socket.disconnect()
      socketRef.current = null
    }
  }, [addRecentEvent])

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

  function renderPlayerPanel(label: string, state?: PlayerPublicState, id?: string) {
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
        {renderPlayerPanel('You', localPlayer, playerId)}
        {renderPlayerPanel('Opponent', opponent, opponentId)}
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
