// Relay + accounts + bots: matches players by room code, runs the match, stores progress.
const http = require("http");
const crypto = require("crypto");
const util = require("util");
const { WebSocketServer } = require("ws");
const { Pool } = require("pg");

const PORT = process.env.PORT || 8080;
const MATCH_TIME = 170;      // seconds of clicking
const COUNTDOWN = 10;        // seconds between "ready" and the start
const BASE_PER_CLICK = 12;   // must match "Neurons Per Click" in the scene
const WIN_REWARD = 30;

const scrypt = util.promisify(crypto.scrypt);
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const BELTS = [
  { id: "white",  price: 0 },
  { id: "yellow", price: 20 },
  { id: "orange", price: 40 },
  { id: "green",  price: 60 },
  { id: "blue",   price: 80 },
  { id: "purple", price: 100 },
  { id: "brown",  price: 150 },
  { id: "red",    price: 200 },
  { id: "black",  price: 300 },
];
const beltIndex = (id) => BELTS.findIndex((b) => b.id === id);
const tierOf = (owned) => Math.max(0, ...owned.map(beltIndex));

// Bot levels, keyed by the selector's item ID. tier null = copy the player's tier.
const BOT_LEVELS = {
  0: { tier: 1,    cps: 4 },  // Easy   (yellow)
  1: { tier: 3,    cps: 6 },  // Normal (green)
  2: { tier: 8,    cps: 8 },  // Hard   (black)
  3: { tier: null, cps: 6 },  // Current level (your belt)
};

// ---------- database ----------

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      salt TEXT NOT NULL,
      pass_hash TEXT NOT NULL,
      coins INTEGER NOT NULL DEFAULT 0,
      owned TEXT[] NOT NULL DEFAULT '{white}',
      equipped TEXT NOT NULL DEFAULT 'white',
      created_at TIMESTAMPTZ DEFAULT now()
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT now()
    )`);
}

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const state = (u) => ({ name: u.display_name, coins: u.coins, owned: u.owned, equipped: u.equipped });

async function hashPassword(pw, salt) {
  return (await scrypt(pw, salt, 64)).toString("hex");
}
async function newSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  await pool.query("INSERT INTO sessions (token_hash, user_id) VALUES ($1, $2)", [sha(token), userId]);
  return token;
}
async function userByToken(token) {
  if (typeof token !== "string" || token.length !== 64) return null;
  const r = await pool.query(
    "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1",
    [sha(token)]
  );
  return r.rows[0] || null;
}
async function award(userId, amount) {
  const r = await pool.query("UPDATE users SET coins = coins + $1 WHERE id = $2 RETURNING coins", [amount, userId]);
  return r.rows[0] ? r.rows[0].coins : undefined;
}

// ---------- HTTP (accounts) ----------

const attempts = new Map(); // ip -> { count, reset }
function limited(req) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const now = Date.now();
  const a = attempts.get(ip);
  if (!a || now > a.reset) { attempts.set(ip, { count: 1, reset: now + 5 * 60 * 1000 }); return false; }
  a.count++;
  return a.count > 20;
}

function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const bad = () => Object.assign(new Error("bad request"), { status: 400 });
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 4096) { reject(bad()); req.destroy(); }
    });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(bad()); } });
    req.on("error", () => reject(bad()));
  });
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split("?")[0];
  try {
    if (req.method === "GET" && url === "/") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      return res.end("ok");
    }

    if (req.method === "POST" && (url === "/register" || url === "/login")) {
      if (limited(req)) return json(res, 429, { error: "Too many attempts, wait a few minutes" });
      const body = await readBody(req);
      const name = String(body.name || "").trim();
      const password = String(body.password || "");

      if (url === "/register") {
        if (!/^[A-Za-z0-9_]{3,16}$/.test(name))
          return json(res, 400, { error: "Name: 3-16 letters, numbers or _" });
        if (password.length < 6 || password.length > 64)
          return json(res, 400, { error: "Password: 6-64 characters" });
        const salt = crypto.randomBytes(16).toString("hex");
        const hash = await hashPassword(password, salt);
        try {
          const r = await pool.query(
            "INSERT INTO users (name, display_name, salt, pass_hash) VALUES ($1, $2, $3, $4) RETURNING *",
            [name.toLowerCase(), name, salt, hash]
          );
          const token = await newSession(r.rows[0].id);
          return json(res, 200, { ...state(r.rows[0]), token });
        } catch (e) {
          if (e.code === "23505") return json(res, 409, { error: "That name is taken" });
          throw e;
        }
      }

      // login
      const r = await pool.query("SELECT * FROM users WHERE name = $1", [name.toLowerCase()]);
      const u = r.rows[0];
      const fail = () => json(res, 401, { error: "Wrong name or password" });
      if (!u) return fail();
      const given = Buffer.from(await hashPassword(password, u.salt), "hex");
      const stored = Buffer.from(u.pass_hash, "hex");
      if (given.length !== stored.length || !crypto.timingSafeEqual(given, stored)) return fail();
      const token = await newSession(u.id);
      return json(res, 200, { ...state(u), token });
    }

    // everything below needs a valid session
    const token = String(req.headers.authorization || "").replace("Bearer ", "");
    const user = await userByToken(token);
    if (!user) return json(res, 401, { error: "Please log in again" });

    if (req.method === "GET" && url === "/me") return json(res, 200, state(user));

    if (req.method === "POST" && url === "/logout") {
      await pool.query("DELETE FROM sessions WHERE token_hash = $1", [sha(token)]);
      return json(res, 200, {});
    }

    if (req.method === "POST" && url === "/buy") {
      const body = await readBody(req);
      const i = beltIndex(body.id);
      if (i === -1) return json(res, 400, { error: "Unknown belt" });
      if (user.owned.includes(body.id)) return json(res, 400, { error: "Already owned" });
      if (i > 0 && !user.owned.includes(BELTS[i - 1].id))
        return json(res, 400, { error: "Unlock the previous belt first" });
      const r = await pool.query(
        `UPDATE users SET coins = coins - $1, owned = array_append(owned, $2)
         WHERE id = $3 AND coins >= $1 AND NOT ($2 = ANY(owned)) RETURNING *`,
        [BELTS[i].price, body.id, user.id]
      );
      if (!r.rows[0]) return json(res, 400, { error: "Not enough coins" });
      return json(res, 200, state(r.rows[0]));
    }

    if (req.method === "POST" && url === "/equip") {
      const body = await readBody(req);
      const r = await pool.query(
        "UPDATE users SET equipped = $1 WHERE id = $2 AND $1 = ANY(owned) RETURNING *",
        [String(body.id), user.id]
      );
      if (!r.rows[0]) return json(res, 400, { error: "You don't own that belt" });
      return json(res, 200, state(r.rows[0]));
    }

    json(res, 404, { error: "Not found" });
  } catch (e) {
    console.error(e);
    json(res, e.status || 500, { error: e.status ? "Bad request" : "Server error" });
  }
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
function setPlayer(ws, u) {
  ws.userId = u.id;
  ws.belt = u.equipped;          // from the account, not from the client
  ws.tier = tierOf(u.owned);
}

// The bot "clicks" on a timer with a little jitter, like a person would.
function botTick(room) {
  if (!room.running) return;
  const bot = room.guest;
  room.scores.guest += BASE_PER_CLICK + bot.tier;
  send(room.host, { t: "score", mine: room.scores.host, theirs: room.scores.guest });
  const delay = (1000 / bot.cps) * (0.7 + Math.random() * 0.6);
  room.botTimer = setTimeout(() => botTick(room), delay);
}

function startMatch(room) {
  room.timers.push(setTimeout(() => {
    room.running = true;
    room.scores = { host: 0, guest: 0 };
    send(room.host, { t: "start", duration: MATCH_TIME });
    send(room.guest, { t: "start", duration: MATCH_TIME });
    if (room.guest && room.guest.isBot) botTick(room);

    room.timers.push(setTimeout(async () => {
      room.running = false;
      const h = room.scores.host, g = room.scores.guest;
      const host = room.host, guest = room.guest;
      const winner = h > g ? host : g > h ? guest : null;
      endRoom(room);

      let coins;
      if (winner && winner.userId) {   // the bot has no userId, so it never gets paid
        try { coins = await award(winner.userId, WIN_REWARD); } catch (e) { console.error(e); }
      }
      send(host,  { t: "end", won: h > g, draw: h === g, coins: winner === host ? coins : undefined });
      send(guest, { t: "end", won: g > h, draw: h === g, coins: winner === guest ? coins : undefined });
    }, MATCH_TIME * 1000));
  }, COUNTDOWN * 1000));
}

wss.on("connection", (ws) => {
  ws.room = null;
  ws.userId = null;
  ws.belt = "white";
  ws.tier = 0;
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });

  ws.on("message", async (raw) => {
    try {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }

      if (msg.t === "host") {
        const code = cleanCode(msg.code);
        if (!code) return send(ws, { t: "error", msg: "Enter a code first" });
        const u = await userByToken(msg.token);
        if (!u) return send(ws, { t: "error", msg: "Please log in again" });
        if (ws.readyState !== 1) return;
        leave(ws);
        if (rooms.has(code)) return send(ws, { t: "error", msg: "That room already exists" });
        setPlayer(ws, u);
        const room = { code, host: ws, guest: null, running: false,
                       scores: { host: 0, guest: 0 }, timers: [] };
        rooms.set(code, room);
        ws.room = room;
        send(ws, { t: "hosted", code });

      } else if (msg.t === "join") {
        const code = cleanCode(msg.code);
        const u = await userByToken(msg.token);
        if (!u) return send(ws, { t: "error", msg: "Please log in again" });
        if (ws.readyState !== 1) return;
        leave(ws);
        const room = rooms.get(code);
        if (!room) return send(ws, { t: "error", msg: "Room doesn't exist" });
        if (room.guest) return send(ws, { t: "error", msg: "Room is full" });
        if (room.host.userId === u.id)
          return send(ws, { t: "error", msg: "You can't play against yourself" });
        setPlayer(ws, u);
        room.guest = ws;
        ws.room = room;
        send(room.host,  { t: "ready", code, opponent_belt: room.guest.belt });
        send(room.guest, { t: "ready", code, opponent_belt: room.host.belt });
        startMatch(room);

      } else if (msg.t === "bot") {
        const u = await userByToken(msg.token);
        if (!u) return send(ws, { t: "error", msg: "Please log in again" });
        if (ws.readyState !== 1) return;
        leave(ws);

        const level = BOT_LEVELS[Number(msg.difficulty)] || BOT_LEVELS[3];
        setPlayer(ws, u);
        const tier = level.tier ?? ws.tier;
        // readyState 0 makes send() ignore the bot, so it never receives anything
        const bot = { isBot: true, readyState: 0, userId: null,
                      belt: BELTS[tier].id, tier, cps: level.cps };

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
        send(room.host,  { t: "score", mine: room.scores.host,  theirs: room.scores.guest });
        send(room.guest, { t: "score", mine: room.scores.guest, theirs: room.scores.host });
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
  const now = Date.now();
  for (const [ip, a] of attempts) if (now > a.reset) attempts.delete(ip);
}, 25000);

initDb()
  .then(() => server.listen(PORT, () => console.log("Relay listening on port " + PORT)))
  .catch((e) => { console.error("DB init failed", e); process.exit(1); });
