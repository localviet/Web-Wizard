const express = require('express')
const cors = require('cors')
const http = require('http')
const { Server } = require('socket.io')

const PORT = process.env.PORT || 3001
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || 'http://localhost:5173'
const STARTING_HP = 100
const MAX_PLAYERS = 2
const MAX_SHIELDS = 3
const SHIELD_DURATION_MS = 700

const app = express()
app.use(cors({ origin: CLIENT_ORIGIN }))
app.use(express.json())

const server = http.createServer(app)
const io = new Server(server, {
  cors: {
    origin: CLIENT_ORIGIN,
    methods: ['GET', 'POST'],
  },
})

const rooms = new Map()

function normalizeRoomCode(roomCode) {
  return roomCode.trim().toUpperCase()
}

function isValidRoomCode(roomCode) {
  return typeof roomCode === 'string' && roomCode.trim().length > 0
}

function getRoom(roomCode) {
  return rooms.get(normalizeRoomCode(roomCode))
}

function createPlayerState() {
  return {
    hp: STARTING_HP,
    shieldActive: false,
    shieldsRemaining: MAX_SHIELDS,
    shieldTimer: null,
  }
}

function serializeRoom(room) {
  return {
    roomCode: room.code,
    players: room.players,
    maxPlayers: MAX_PLAYERS,
    playerState: Object.fromEntries(
      Object.entries(room.playerState).map(([playerId, state]) => [
        playerId,
        {
          hp: state.hp,
          shieldActive: state.shieldActive,
          shieldsRemaining: state.shieldsRemaining,
        },
      ]),
    ),
  }
}

function emitRoomState(room) {
  io.to(room.code).emit('room-state', serializeRoom(room))
}

function createRoom(roomCode, socket) {
  const normalizedCode = normalizeRoomCode(roomCode)
  const room = {
    code: normalizedCode,
    players: [socket.id],
    playerState: {
      [socket.id]: createPlayerState(),
    },
  }

  rooms.set(normalizedCode, room)
  socket.join(normalizedCode)
  socket.data.roomCode = normalizedCode

  return room
}

function joinRoom(roomCode, socket) {
  const room = getRoom(roomCode)

  if (!room) {
    return { ok: false, error: 'Room not found.' }
  }

  if (room.players.length >= MAX_PLAYERS) {
    return { ok: false, error: 'Room is full.' }
  }

  room.players.push(socket.id)
  room.playerState[socket.id] = createPlayerState()
  socket.join(room.code)
  socket.data.roomCode = room.code

  const joinedEvent = {
    playerId: socket.id,
    message: 'Opponent joined the room.',
    createdAt: Date.now(),
  }

  socket.to(room.code).emit('player-joined', joinedEvent)
  io.to(room.code).emit('spell-event', joinedEvent)
  emitRoomState(room)

  return {
    ok: true,
    playerId: socket.id,
    ...serializeRoom(room),
  }
}

function leaveCurrentRoom(socket) {
  const roomCode = socket.data.roomCode

  if (!roomCode) {
    return
  }

  const room = getRoom(roomCode)
  if (!room) {
    socket.data.roomCode = null
    return
  }

  const state = room.playerState[socket.id]
  if (state?.shieldTimer) {
    clearTimeout(state.shieldTimer)
  }

  room.players = room.players.filter((playerId) => playerId !== socket.id)
  delete room.playerState[socket.id]
  socket.leave(roomCode)
  socket.data.roomCode = null

  if (room.players.length === 0) {
    rooms.delete(roomCode)
    return
  }

  const leftEvent = {
    playerId: socket.id,
    message: 'Opponent left the room.',
    createdAt: Date.now(),
  }

  socket.to(roomCode).emit('player-left', leftEvent)
  io.to(roomCode).emit('spell-event', leftEvent)
  emitRoomState(room)
}

function getOpponentId(room, playerId) {
  return room.players.find((id) => id !== playerId)
}

function createSpellEvent(playerId, spell, message, extra = {}) {
  return {
    playerId,
    spell,
    message,
    createdAt: Date.now(),
    ...extra,
  }
}

function handleShield(room, socket) {
  const player = room.playerState[socket.id]

  if (player.shieldActive) {
    return createSpellEvent(socket.id, 'Shield', 'Shield is already active.')
  }

  if (player.shieldsRemaining <= 0) {
    return createSpellEvent(socket.id, 'Shield', 'No shields remaining.')
  }

  player.shieldsRemaining -= 1
  player.shieldActive = true

  player.shieldTimer = setTimeout(() => {
    player.shieldActive = false
    player.shieldTimer = null
    io.to(room.code).emit(
      'spell-event',
      createSpellEvent(socket.id, 'Shield', 'Shield faded.'),
    )
    emitRoomState(room)
  }, SHIELD_DURATION_MS)

  return createSpellEvent(
    socket.id,
    'Shield',
    `Shield active for ${SHIELD_DURATION_MS}ms.`,
  )
}

function handleAttack(room, socket, spell) {
  const opponentId = getOpponentId(room, socket.id)

  if (!opponentId) {
    return createSpellEvent(socket.id, spell, `${spell} cast. Waiting for opponent.`)
  }

  const opponent = room.playerState[opponentId]
  const fireballBlocked = spell === 'Fireball' && opponent.shieldActive

  if (fireballBlocked) {
    return createSpellEvent(socket.id, spell, 'Fireball was blocked by Shield.', {
      targetId: opponentId,
      blocked: true,
      damage: 0,
    })
  }

  const damage = spell === 'Fireball' ? 30 : 10
  opponent.hp = Math.max(0, opponent.hp - damage)

  return createSpellEvent(socket.id, spell, `${spell} hit for ${damage} damage.`, {
    targetId: opponentId,
    blocked: false,
    damage,
  })
}

function castSpell(room, socket, spell) {
  if (spell === 'Shield') {
    return handleShield(room, socket)
  }

  if (spell === 'Fireball' || spell === 'Magic Bolt') {
    return handleAttack(room, socket, spell)
  }

  return createSpellEvent(socket.id, spell, 'Unknown spell.')
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, rooms: rooms.size })
})

io.on('connection', (socket) => {
  socket.emit('connected', { playerId: socket.id })

  socket.on('create-room', (roomCode, callback) => {
    if (!isValidRoomCode(roomCode)) {
      callback?.({ ok: false, error: 'Room code is required.' })
      return
    }

    const normalizedCode = normalizeRoomCode(roomCode)
    if (rooms.has(normalizedCode)) {
      callback?.({ ok: false, error: 'Room already exists.' })
      return
    }

    leaveCurrentRoom(socket)
    const room = createRoom(normalizedCode, socket)

    callback?.({
      ok: true,
      playerId: socket.id,
      ...serializeRoom(room),
    })
    emitRoomState(room)
  })

  socket.on('join-room', (roomCode, callback) => {
    if (!isValidRoomCode(roomCode)) {
      callback?.({ ok: false, error: 'Room code is required.' })
      return
    }

    leaveCurrentRoom(socket)
    callback?.(joinRoom(roomCode, socket))
  })

  socket.on('spell-cast', (spell, callback) => {
    const roomCode = socket.data.roomCode
    const room = roomCode ? getRoom(roomCode) : null

    if (!room || !room.playerState[socket.id]) {
      callback?.({ ok: false, error: 'Join a room before casting.' })
      return
    }

    const event = castSpell(room, socket, spell)

    socket.to(room.code).emit('spell-cast', event)
    io.to(room.code).emit('spell-event', event)
    emitRoomState(room)

    callback?.({ ok: true, event, ...serializeRoom(room) })
  })

  socket.on('disconnect', () => {
    leaveCurrentRoom(socket)
  })
})

server.listen(PORT, () => {
  console.log(`Wizard 1v1 server listening on http://localhost:${PORT}`)
})
