const express = require("express");
const cors = require("cors");
const http = require("http");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 3001;
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || "http://localhost:5173";
const STARTING_HP = 100;
const MAX_PLAYERS = 2;
const MAX_SHIELDS = 3;
const SHIELD_DURATION_MS = 700;

const app = express();
app.use(cors({ origin: CLIENT_ORIGIN }));
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: CLIENT_ORIGIN,
    methods: ["GET", "POST"],
  },
});

const rooms = new Map();

function normalizeRoomCode(roomCode) {
  return roomCode.trim().toUpperCase();
}

function isValidRoomCode(roomCode) {
  return typeof roomCode === "string" && roomCode.trim().length > 0;
}

function getRoom(roomCode) {
  return rooms.get(normalizeRoomCode(roomCode));
}

function createPlayerState() {
  return {
    hp: STARTING_HP,
    shieldActive: false,
    shieldsRemaining: MAX_SHIELDS,
    shieldTimer: null,
  };
}

function clearShieldTimer(playerState) {
  if (playerState.shieldTimer) {
    clearTimeout(playerState.shieldTimer);
    playerState.shieldTimer = null;
  }
}

function serializeRoom(room) {
  return {
    roomCode: room.code,
    players: room.players,
    maxPlayers: MAX_PLAYERS,
    winnerId: room.winnerId,
    matchEndedAt: room.matchEndedAt,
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
  };
}

function emitRoomState(room) {
  io.to(room.code).emit("room-state", serializeRoom(room));
}

function relayWebRtcSignal(socket, eventName, payload) {
  const roomCode = socket.data.roomCode;
  const room = roomCode ? getRoom(roomCode) : null;

  if (!room || !room.players.includes(socket.id)) {
    return;
  }

  socket.to(room.code).emit(eventName, {
    from: socket.id,
    ...payload,
  });
}

function createRoom(roomCode, socket) {
  const normalizedCode = normalizeRoomCode(roomCode);
  const room = {
    code: normalizedCode,
    players: [socket.id],
    winnerId: null,
    matchEndedAt: null,
    playerState: {
      [socket.id]: createPlayerState(),
    },
  };

  rooms.set(normalizedCode, room);
  socket.join(normalizedCode);
  socket.data.roomCode = normalizedCode;

  return room;
}

function joinRoom(roomCode, socket) {
  const room = getRoom(roomCode);

  if (!room) {
    return { ok: false, error: "Room not found." };
  }

  if (room.players.length >= MAX_PLAYERS) {
    return { ok: false, error: "Room is full." };
  }

  room.players.push(socket.id);
  room.playerState[socket.id] = createPlayerState();
  socket.join(room.code);
  socket.data.roomCode = room.code;

  const joinedEvent = {
    playerId: socket.id,
    message: "Opponent joined the room.",
    createdAt: Date.now(),
  };

  socket.to(room.code).emit("player-joined", joinedEvent);
  io.to(room.code).emit("spell-event", joinedEvent);
  emitRoomState(room);

  return {
    ok: true,
    playerId: socket.id,
    ...serializeRoom(room),
  };
}

function leaveCurrentRoom(socket) {
  const roomCode = socket.data.roomCode;

  if (!roomCode) {
    return;
  }

  const room = getRoom(roomCode);
  if (!room) {
    socket.data.roomCode = null;
    return;
  }

  const state = room.playerState[socket.id];
  if (state) {
    clearShieldTimer(state);
  }

  room.players = room.players.filter((playerId) => playerId !== socket.id);
  delete room.playerState[socket.id];
  socket.leave(roomCode);
  socket.data.roomCode = null;

  if (room.players.length === 0) {
    rooms.delete(roomCode);
    return;
  }

  const leftEvent = {
    playerId: socket.id,
    message: "Opponent left the room.",
    createdAt: Date.now(),
  };

  socket.to(roomCode).emit("player-left", leftEvent);
  io.to(roomCode).emit("spell-event", leftEvent);
  emitRoomState(room);
}

function getOpponentId(room, playerId) {
  return room.players.find((id) => id !== playerId);
}

function createSpellEvent(playerId, spell, message, extra = {}) {
  return {
    playerId,
    spell,
    message,
    createdAt: Date.now(),
    ...extra,
  };
}

function endMatch(room, winnerId) {
  room.winnerId = winnerId;
  room.matchEndedAt = Date.now();

  Object.values(room.playerState).forEach((playerState) => {
    clearShieldTimer(playerState);
    playerState.shieldActive = false;
  });
}

function resetMatch(room) {
  Object.values(room.playerState).forEach((playerState) => {
    clearShieldTimer(playerState);
  });

  room.winnerId = null;
  room.matchEndedAt = null;
  room.playerState = Object.fromEntries(
    room.players.map((playerId) => [playerId, createPlayerState()]),
  );
}

function handleShield(room, socket) {
  const player = room.playerState[socket.id];

  if (player.shieldActive) {
    return createSpellEvent(socket.id, "Shield", "Shield is already active.");
  }

  if (player.shieldsRemaining <= 0) {
    return createSpellEvent(socket.id, "Shield", "No shields remaining.");
  }

  player.shieldsRemaining -= 1;
  player.shieldActive = true;

  player.shieldTimer = setTimeout(() => {
    player.shieldActive = false;
    player.shieldTimer = null;
    io.to(room.code).emit(
      "spell-event",
      createSpellEvent(socket.id, "Shield", "Shield faded."),
    );
    emitRoomState(room);
  }, SHIELD_DURATION_MS);

  return createSpellEvent(
    socket.id,
    "Shield",
    `Shield active for ${SHIELD_DURATION_MS}ms.`,
  );
}

function handleAttack(room, socket, spell) {
  const opponentId = getOpponentId(room, socket.id);

  if (!opponentId) {
    return createSpellEvent(
      socket.id,
      spell,
      `${spell} cast. Waiting for opponent.`,
    );
  }

  const opponent = room.playerState[opponentId];
  const fireballBlocked = spell === "Fireball" && opponent.shieldActive;

  if (fireballBlocked) {
    return createSpellEvent(
      socket.id,
      spell,
      "Fireball was blocked by Shield.",
      {
        targetId: opponentId,
        blocked: true,
        damage: 0,
      },
    );
  }

  const damage = spell === "Fireball" ? 30 : 5;
  opponent.hp = Math.max(0, opponent.hp - damage);
  const matchEnded = opponent.hp === 0;

  if (matchEnded) {
    endMatch(room, socket.id);
  }

  return createSpellEvent(
    socket.id,
    spell,
    matchEnded
      ? `${spell} hit for ${damage} damage. Match over.`
      : `${spell} hit for ${damage} damage.`,
    {
      targetId: opponentId,
      blocked: false,
      damage,
      winnerId: matchEnded ? socket.id : null,
    },
  );
}

function castSpell(room, socket, spell) {
  if (spell === "Shield") {
    return handleShield(room, socket);
  }

  if (spell === "Fireball" || spell === "Magic Bolt") {
    return handleAttack(room, socket, spell);
  }

  return createSpellEvent(socket.id, spell, "Unknown spell.");
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, rooms: rooms.size });
});

io.on("connection", (socket) => {
  socket.emit("connected", { playerId: socket.id });

  socket.on("create-room", (roomCode, callback) => {
    if (!isValidRoomCode(roomCode)) {
      callback?.({ ok: false, error: "Room code is required." });
      return;
    }

    const normalizedCode = normalizeRoomCode(roomCode);
    if (rooms.has(normalizedCode)) {
      callback?.({ ok: false, error: "Room already exists." });
      return;
    }

    leaveCurrentRoom(socket);
    const room = createRoom(normalizedCode, socket);

    callback?.({
      ok: true,
      playerId: socket.id,
      ...serializeRoom(room),
    });
    emitRoomState(room);
  });

  socket.on("join-room", (roomCode, callback) => {
    if (!isValidRoomCode(roomCode)) {
      callback?.({ ok: false, error: "Room code is required." });
      return;
    }

    leaveCurrentRoom(socket);
    callback?.(joinRoom(roomCode, socket));
  });

  socket.on("spell-cast", (spell, callback) => {
    const roomCode = socket.data.roomCode;
    const room = roomCode ? getRoom(roomCode) : null;

    if (!room || !room.playerState[socket.id]) {
      callback?.({ ok: false, error: "Join a room before casting." });
      return;
    }

    if (room.winnerId) {
      callback?.({ ok: false, error: "Match is over. Start a rematch." });
      return;
    }

    const event = castSpell(room, socket, spell);

    socket.to(room.code).emit("spell-cast", event);
    io.to(room.code).emit("spell-event", event);
    emitRoomState(room);

    callback?.({ ok: true, event, ...serializeRoom(room) });
  });

  socket.on("rematch", (callback) => {
    const roomCode = socket.data.roomCode;
    const room = roomCode ? getRoom(roomCode) : null;

    if (!room || !room.playerState[socket.id]) {
      callback?.({ ok: false, error: "Join a room before rematching." });
      return;
    }

    if (!room.matchEndedAt) {
      callback?.({ ok: false, error: "The match is still active." });
      return;
    }

    const elapsed = Date.now() - room.matchEndedAt;
    if (elapsed < 5000) {
      callback?.({
        ok: false,
        error: `Rematch unlocks in ${Math.ceil((5000 - elapsed) / 1000)}s.`,
      });
      return;
    }

    resetMatch(room);
    const event = createSpellEvent(socket.id, "Shield", "Rematch started.");

    io.to(room.code).emit("spell-event", event);
    emitRoomState(room);
    callback?.({ ok: true, ...serializeRoom(room) });
  });

  socket.on("leave-room", (callback) => {
    leaveCurrentRoom(socket);
    callback?.({ ok: true });
  });

  socket.on("webrtc-offer", (description) => {
    relayWebRtcSignal(socket, "webrtc-offer", { description });
  });

  socket.on("webrtc-answer", (description) => {
    relayWebRtcSignal(socket, "webrtc-answer", { description });
  });

  socket.on("webrtc-ice-candidate", (candidate) => {
    relayWebRtcSignal(socket, "webrtc-ice-candidate", { candidate });
  });

  socket.on("disconnect", () => {
    leaveCurrentRoom(socket);
  });
});

server.listen(PORT, () => {
  console.log(`Wizard 1v1 server listening on http://localhost:${PORT}`);
});
