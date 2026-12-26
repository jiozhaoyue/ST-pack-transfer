/**
 * ST-pack-transfer 极轻 WebRTC 信令交换 Worker（Cloudflare Workers 免费层可用）
 * 仅暂存 10 分钟内的 SDP 取件码（≤64 KB），不触碰任何用户数据包与聊天记录。
 */
const ROOM_TTL_SEC = 600;
const MAX_BODY_BYTES = 64 * 1024;
const memRooms = new Map();

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

function genRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

async function readRoom(env, code) {
  if (env.ROOMS) {
    const raw = await env.ROOMS.get(code);
    return raw ? JSON.parse(raw) : null;
  }
  const entry = memRooms.get(code);
  if (!entry || entry.expiresAt < Date.now()) {
    memRooms.delete(code);
    return null;
  }
  return entry;
}

async function writeRoom(env, code, data) {
  if (env.ROOMS) {
    await env.ROOMS.put(code, JSON.stringify(data), { expirationTtl: ROOM_TTL_SEC });
    return;
  }
  memRooms.set(code, data);
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');

    if (request.method === 'POST' && path === '/v1/room') {
      const text = await request.text();
      if (text.length > MAX_BODY_BYTES) return json({ error: 'payload_too_large' }, 413);
      const { offerCode } = JSON.parse(text || '{}');
      if (!offerCode || typeof offerCode !== 'string') return json({ error: 'missing_offer' }, 400);
      const roomCode = genRoomCode();
      const expiresAt = Date.now() + ROOM_TTL_SEC * 1000;
      await writeRoom(env, roomCode, { offerCode, answerCode: '', expiresAt });
      return json({ roomCode, expiresAt }, 201);
    }

    const answerMatch = path.match(/^\/v1\/room\/([A-Z0-9]{4,12})\/answer$/i);
    if (request.method === 'POST' && answerMatch) {
      const code = answerMatch[1].toUpperCase();
      const room = await readRoom(env, code);
      if (!room) return json({ error: 'room_not_found' }, 404);
      const text = await request.text();
      if (text.length > MAX_BODY_BYTES) return json({ error: 'payload_too_large' }, 413);
      const { answerCode } = JSON.parse(text || '{}');
      if (!answerCode || typeof answerCode !== 'string') return json({ error: 'missing_answer' }, 400);
      room.answerCode = answerCode;
      await writeRoom(env, code, room);
      return json({ ok: true });
    }

    const getMatch = path.match(/^\/v1\/room\/([A-Z0-9]{4,12})$/i);
    if (request.method === 'GET' && getMatch) {
      const code = getMatch[1].toUpperCase();
      const room = await readRoom(env, code);
      if (!room) return json({ error: 'room_not_found' }, 404);
      return json(room);
    }

    return json({ ok: true, service: 'st-pack-signaling' });
  },
};
