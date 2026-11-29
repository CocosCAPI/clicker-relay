// Relay + bots + combat. No accounts and no database: progress is saved on each player's device.
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const MATCH_TIME = 170;      // seconds of clicking
const COUNTDOWN = 10;        // seconds between "ready" and the start
const BASE_PER_CLICK = 12;   // must match "Neurons Per Click" in the scene

// ---------- combat settings ----------
const ATTACK_COOLDOWN_MS = 30000;
const SHIELD_COOLDOWN_MS = 1000;
const TRAVEL_MS = 500;           // flight time of the sword (must match TRAVEL in combat.gd)
const SHIELD_ACTIVE_MS = 600;    // how long a raised shield protects (must match SHIELD_TIME in combat.gd)
const GRACE_MS = 450;            // late window: the sword lands on screen this long after TRAVEL_MS (must match GRACE in combat.gd)
const DAMAGE = 500;  // neurons the victim loses per sword hit. Their score can go below zero.

// ---------- punch settings ----------
const PUNCH_COOLDOWN_MS = 10000;  // must match PUNCH_COOLDOWN in combat.gd (10 s)
const PUNCH_BASE_DAMAGE = 200;    // white belt
const PUNCH_PER_BELT = 100;       // extra damage for every belt (black belt = 200 + 8 * 100 = 1000)
const BOT_PUNCH_RATE = 1.0;       // how often bots punch compared to how often they swing the sword (1 = same, 0.5 = half as often, 0 = never)
const PUNCH_SPEED_PER_BELT = 0.15; // the punch is 15% faster with every belt (black = 2.2x). Must match combat.gd

const BELTS = ["white", "yellow", "orange", "green", "blue", "purple", "brown", "red", "black"];

// Bot levels, keyed by the selector's item ID. tier null = copy the player's tier.
const BOT_LEVELS = {
  0: { tier: 1 },     // Easy   (yellow)
  1: { tier: 3 },     // Normal (green)
  2: { tier: 8 },     // Hard   (black)
  3: { tier: null },  // Current level (your belt)
};

// Everything about a bot gets harder with every belt (0 = white ... 8 = black).
//   cps    clicks per second
//   block  chance it tries to parry your sword (never above 80%, so every bot can be hit)
//   spread timing error of its parry in ms (smaller = more precise, so fewer misses)
//   react  its fastest reaction time in ms
//   aggro  chance per second to attack once its sword is ready
//   wobble how much its click speed drifts up and down (human-like)
//   pause  chance per click to rest for a moment (less often on higher belts)
function botStats(tier) {
  const f = tier / 8;
  return {
    tier,
    skill: f,
    cps: 3.5 + 4.5 * f,
    block: 0.10 + 0.70 * f,
    spread: 60 + 350 * (1 - f),
    react: 380 - 150 * f,
    aggro: 0.02 + 0.28 * f,
    wobble: 0.10 + 0.15 * f,
    pause: 0.04 - 0.03 * f,
  };
}

// ---------- HTTP (just a health check) ----------

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("ok");
});

// ---------- WebSocket (matches) ----------

const wss = new WebSocketServer({ server, maxPayload: 1024 });
const rooms = new Map(); // code -> room

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function cleanCode(c) {
  return String(c || "").trim().toUpperCase().slice(0, 12);
}
function endRoom(room) {
  room.timers.forEach(clearTimeout);
  clearTimeout(room.botTimer);
  clearTimeout(room.botCombatTimer);
  room.timers = [];
  rooms.delete(room.code);
  for (const p of [room.host, room.guest]) if (p) p.room = null;
}
function leave(ws) {
  const room = ws.room;
  if (!room) return;
  const other = room.host === ws ? room.guest : room.host;
  endRoom(room);
  send(other, { t: "opponent_left" });
}

// The client sends its own belt and tier (they are saved on the player's device).
function setPlayer(ws, msg) {
  const tier = Math.max(0, Math.min(8, Math.floor(Number(msg.tier) || 0)));
  ws.tier = tier;
  ws.belt = BELTS.includes(msg.belt) ? msg.belt : BELTS[tier];
  resetCombat(ws);
}
function resetCombat(p) {
  p.attackReadyAt = 0;
  p.punchReadyAt = 0;
  p.shieldReadyAt = 0;
  p.shieldAt = 0;
}

function pushScores(room) {
  send(room.host,  { t: "score", mine: room.scores.host,  theirs: room.scores.guest });
  send(room.guest, { t: "score", mine: room.scores.guest, theirs: room.scores.host });
}

// ---------- combat ----------

function opponentOf(room, p) {
  return room.host === p ? room.guest : room.host;
}

function doShield(room, p) {
  const now = Date.now();
  if (!room.running || now < p.shieldReadyAt) return;
  p.shieldReadyAt = now + SHIELD_COOLDOWN_MS;
  p.shieldAt = now;
  send(p, { t: "shield", by: "me" });
  send(opponentOf(room, p), { t: "shield", by: "them" });
}

// Two kinds of strike. Both fly at the opponent and both can be blocked by a shield.
//   travelMs  how long the strike flies before it lands
//   graceMs   how long after landing a shield still counts
// The punch gets faster with every belt, so higher belts leave less time to react.
function punchSpeed(tier) { return 1 + PUNCH_SPEED_PER_BELT * tier; }

const STRIKES = {
  sword: { readyKey: "attackReadyAt", cooldown: ATTACK_COOLDOWN_MS,
           startMsg: "attack", resultMsg: "attack_result",
           damage: () => DAMAGE,
           travelMs: () => TRAVEL_MS,
           graceMs: () => GRACE_MS,
           extra: () => ({}) },
  punch: { readyKey: "punchReadyAt", cooldown: PUNCH_COOLDOWN_MS,
           startMsg: "punch", resultMsg: "punch_result",
           damage: (a) => PUNCH_BASE_DAMAGE + PUNCH_PER_BELT * a.tier,
           travelMs: (a) => TRAVEL_MS / punchSpeed(a.tier),
           graceMs: (a) => GRACE_MS / punchSpeed(a.tier),
           extra: (a) => ({ tier: a.tier }) },   // the clients use the tier for speed and the fire effect
};

function doStrike(room, attacker, kind) {
  const cfg = STRIKES[kind];
  const now = Date.now();
  if (!room.running || now < attacker[cfg.readyKey]) return;
  const foe = opponentOf(room, attacker);
  if (!foe) return;
  attacker[cfg.readyKey] = now + cfg.cooldown;
  const travelMs = cfg.travelMs(attacker);
  const graceMs = cfg.graceMs(attacker);
  const hitAt = now + travelMs;
  const damage = cfg.damage(attacker);
  const extra = cfg.extra(attacker);

  send(attacker, { t: cfg.startMsg, by: "me", travel: travelMs / 1000, ...extra });
  send(foe, { t: cfg.startMsg, by: "them", travel: travelMs / 1000, ...extra });

  if (foe.isBot) botReact(room, foe, hitAt);

  room.timers.push(setTimeout(() => {
    if (!room.running) return;
    const s = foe.shieldAt || 0;
    console.log(`${kind} check: shield offset = ${s ? Math.round(s - hitAt) : "never raised"} ms (window: -${SHIELD_ACTIVE_MS} to +${Math.round(graceMs)})`);
    // The shield protects from the moment it is raised until SHIELD_ACTIVE_MS later.
    const blocked = s > 0 && s >= hitAt - SHIELD_ACTIVE_MS && s <= hitAt + graceMs;
    if (blocked && foe.isBot) foe.lastParryAt = Date.now();
    if (!blocked) {
      const victimKey = room.host === foe ? "host" : "guest";
      room.scores[victimKey] -= damage;   // no Math.max: it is allowed to go negative
      pushScores(room);
    }
    send(attacker, { t: cfg.resultMsg, by: "me", blocked });
    send(foe, { t: cfg.resultMsg, by: "them", blocked });
  }, travelMs + graceMs));
}

function doAttack(room, attacker) { doStrike(room, attacker, "sword"); }
function doPunch(room, attacker) { doStrike(room, attacker, "punch"); }

// ---------- bot behavior ----------

// The bot "clicks" on a timer. Speed drifts and it rests now and then, like a person.
function botTick(room) {
  if (!room.running) return;
  const bot = room.guest;
  room.scores.guest += BASE_PER_CLICK + bot.tier;
  send(room.host, { t: "score", mine: room.scores.host, theirs: room.scores.guest });
  const drift = 1 + bot.wobble * Math.sin(Date.now() / 3000 + bot.phase);
  let delay = (1000 / (bot.cps * drift)) * (0.7 + Math.random() * 0.6);
  if (Math.random() < bot.pause) delay += 400 + Math.random() * 600;
  room.botTimer = setTimeout(() => botTick(room), delay);
}

// Decides when the bot swings its sword or throws a punch. Better bots strike more often,
// and extra often while your shield is still recharging. The bot's belt decides everything
// about its punch (damage, speed, fire), exactly like for a real player.
function botCombatTick(room) {
  if (!room.running) return;
  const bot = room.guest, human = room.host;
  const now = Date.now();
  // At most one strike per tick, and the order is random so neither one always goes first.
  const kinds = Math.random() < 0.5 ? ["sword", "punch"] : ["punch", "sword"];
  for (const kind of kinds) {
    if (now < bot[STRIKES[kind].readyKey]) continue;
    let chance = bot.aggro * 0.5; // this runs every 500 ms
    if (kind === "punch") chance *= BOT_PUNCH_RATE;
    if (now < human.shieldReadyAt) chance *= 1 + 2 * bot.skill;
    if (Math.random() < chance) {
      doStrike(room, bot, kind);
      break;
    }
  }
  room.botCombatTimer = setTimeout(() => botCombatTick(room), 500);
}

// The bot sees your sword coming and tries to raise its shield.
function botReact(room, bot, hitAt) {
  const now = Date.now();
  let when = null;
  let chance = bot.block;
  if (now - (bot.lastParryAt || 0) < 8000) chance *= 0.5;   // it just parried, so it is less likely to again
  if (Math.random() < chance) {
    // It aims for the middle of the parry window, but its timing is never perfect.
    // Lower belts have a bigger timing error, so they miss the window more often.
    const noise = (Math.random() + Math.random() - 1) * bot.spread;
    when = Math.max(hitAt - 150 + noise, now + bot.react);
  } else if (Math.random() < 0.4) {
    when = now + 40 + Math.random() * 80;                   // panics and shields way too early
  }
  if (when === null) return;
  room.timers.push(setTimeout(() => {
    if (!room.running) return;
    const now = Date.now();
    if (now < bot.shieldReadyAt) return;
    bot.shieldReadyAt = now + SHIELD_COOLDOWN_MS;
    bot.shieldAt = now;
    send(room.host, { t: "shield", by: "them" });
  }, Math.max(0, when - Date.now())));
}

// ---------- match flow ----------

function startMatch(room) {
  room.timers.push(setTimeout(() => {
    room.running = true;
    room.scores = { host: 0, guest: 0 };
    resetCombat(room.host);
    resetCombat(room.guest);
    send(room.host, { t: "start", duration: MATCH_TIME });
    send(room.guest, { t: "start", duration: MATCH_TIME });
    if (room.guest && room.guest.isBot) {
      room.guest.attackReadyAt = Date.now() + 8000; // no sword in the first seconds
      room.guest.punchReadyAt = Date.now() + 8000;  // no punch either
      botTick(room);
      botCombatTick(room);
    }

    room.timers.push(setTimeout(() => {
      room.running = false;
      const h = room.scores.host, g = room.scores.guest;
      const host = room.host, guest = room.guest;
      endRoom(room);
      send(host,  { t: "end", won: h > g, draw: h === g });
      send(guest, { t: "end", won: g > h, draw: h === g });
    }, MATCH_TIME * 1000));
  }, COUNTDOWN * 1000));
}

wss.on("connection", (ws) => {
  ws.room = null;
  ws.belt = "white";
  ws.tier = 0;
  resetCombat(ws);
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });

  ws.on("message", (raw) => {
    try {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }

      if (msg.t === "host") {
        const code = cleanCode(msg.code);
        if (!code) return send(ws, { t: "error", msg: "Enter a code first" });
        leave(ws);
        if (rooms.has(code)) return send(ws, { t: "error", msg: "That room already exists" });
        setPlayer(ws, msg);
        const room = { code, host: ws, guest: null, running: false,
                       scores: { host: 0, guest: 0 }, timers: [] };
        rooms.set(code, room);
        ws.room = room;
        send(ws, { t: "hosted", code });

      } else if (msg.t === "join") {
        const code = cleanCode(msg.code);
        leave(ws);
        const room = rooms.get(code);
        if (!room) return send(ws, { t: "error", msg: "Room doesn't exist" });
        if (room.guest) return send(ws, { t: "error", msg: "Room is full" });
        setPlayer(ws, msg);
        room.guest = ws;
        ws.room = room;
        send(room.host,  { t: "ready", code, opponent_belt: room.guest.belt });
        send(room.guest, { t: "ready", code, opponent_belt: room.host.belt });
        startMatch(room);

      } else if (msg.t === "bot") {
        leave(ws);
        setPlayer(ws, msg);
        const level = BOT_LEVELS[Number(msg.difficulty)] || BOT_LEVELS[3];
        const tier = level.tier ?? ws.tier;
        // readyState 0 makes send() ignore the bot, so it never receives anything
        const bot = { isBot: true, readyState: 0, belt: BELTS[tier],
                      ...botStats(tier), phase: Math.random() * 6.28 };
        resetCombat(bot);

        let code;
        do { code = "BOT-" + crypto.randomBytes(3).toString("hex").toUpperCase(); }
        while (rooms.has(code));

        const room = { code, host: ws, guest: bot, running: false,
                       scores: { host: 0, guest: 0 }, timers: [] };
        rooms.set(code, room);
        ws.room = room;
        send(ws, { t: "ready", code, opponent_belt: bot.belt });
        startMatch(room);

      } else if (msg.t === "click") {
        const room = ws.room;
        if (!room || !room.running) return;
        room.scores[room.host === ws ? "host" : "guest"] += BASE_PER_CLICK + ws.tier;
        pushScores(room);

      } else if (msg.t === "attack") {
        if (ws.room) doAttack(ws.room, ws);

      } else if (msg.t === "punch") {
        if (ws.room) doPunch(ws.room, ws);

      } else if (msg.t === "shield") {
        if (ws.room) doShield(ws.room, ws);
      }
    } catch (e) {
      console.error(e);
    }
  });

  ws.on("close", () => leave(ws));
  ws.on("error", () => leave(ws));
});

setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 25000);

server.listen(PORT, () => console.log("Relay listening on port " + PORT));
