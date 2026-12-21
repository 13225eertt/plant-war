/* 房间服务器：同一地址上的两台手机用短房间号联机。
   只转发操作和局面，不改对战数值。 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 4173;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const rooms = new Map();

function sendText(socket, obj) {
  if (!socket || socket.destroyed) return;
  const payload = Buffer.from(JSON.stringify(obj));
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}

function makeCode() {
  for (let n = 0; n < 20; n++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += ALPHABET[crypto.randomInt(ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
  return null;
}

function other(room, ws) {
  return room.players.find(function (p) { return p.ws !== ws; });
}

function closeRoom(code, reason) {
  const room = rooms.get(code);
  if (!room) return;
  room.players.forEach(function (p) {
    sendText(p.ws, { t: 'peer-left', message: reason });
  });
  rooms.delete(code);
}

function leave(ws) {
  if (!ws.roomCode) return;
  const code = ws.roomCode;
  const room = rooms.get(code);
  ws.roomCode = null;
  if (!room) return;
  room.players = room.players.filter(function (p) { return p.ws !== ws; });
  if (!room.players.length) {
    rooms.delete(code);
    return;
  }
  sendText(room.players[0].ws, { t: 'peer-left', message: '对方断开了连接。' });
  rooms.delete(code);
}

function onMessage(ws, msg) {
  if (!msg || typeof msg.t !== 'string') return;
  if (msg.t === 'create') {
    if (ws.roomCode) leave(ws);
    const side = msg.side === 'zombie' ? 'zombie' : 'plant';
    const code = makeCode();
    if (!code) {
      sendText(ws, { t: 'error', message: '现在开不了新房间，请稍后再试。' });
      return;
    }
    const room = { code: code, players: [{ ws: ws, side: side, host: true }] };
    rooms.set(code, room);
    ws.roomCode = code;
    sendText(ws, { t: 'created', code: code, side: side, host: true });
    return;
  }
  if (msg.t === 'join') {
    const code = String(msg.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    const room = rooms.get(code);
    if (!room) {
      sendText(ws, { t: 'error', message: '没有这个房间。请核对房间号。' });
      return;
    }
    if (room.players.length >= 2) {
      sendText(ws, { t: 'error', message: '这个房间已经满了。' });
      return;
    }
    if (ws.roomCode) leave(ws);
    const host = room.players[0];
    const side = host.side === 'plant' ? 'zombie' : 'plant';
    room.players.push({ ws: ws, side: side, host: false });
    ws.roomCode = code;
    sendText(ws, { t: 'joined', code: code, side: side, peerSide: host.side, host: false });
    sendText(host.ws, { t: 'peer', code: code, side: host.side, peerSide: side });
    sendText(host.ws, { t: 'start' });
    sendText(ws, { t: 'start' });
    return;
  }
  const room = rooms.get(ws.roomCode || '');
  if (!room) return;
  const me = room.players.find(function (p) { return p.ws === ws; });
  const peer = other(room, ws);
  if (!me || !peer) return;
  if (msg.t === 'input') {
    if (me.host) return;
    const op = msg.cmd && msg.cmd.op;
    const plantOp = op === 'plant' || op === 'shovel' || op === 'sun' || op === 'board';
    const zombieOp = op === 'zombie';
    if (plantOp && me.side !== 'plant') return;
    if (zombieOp && me.side !== 'zombie') return;
    if (!plantOp && !zombieOp) return;
    sendText(peer.ws, { t: 'input', cmd: msg.cmd });
    return;
  }
  if (msg.t === 'state') {
    if (!me.host) return;
    sendText(peer.ws, { t: 'state', snap: msg.snap, paused: !!msg.paused });
    return;
  }
  if (msg.t === 'pause') {
    sendText(peer.ws, { t: 'pause', on: !!msg.on });
    return;
  }
  if (msg.t === 'pick') {
    if (me.host) return;
    const host = room.players.filter(function (p) { return p.host; })[0];
    if (!host) return;
    sendText(host.ws, { t: 'pick', id: String(msg.id || ''), side: me.side });
    return;
  }
  if (msg.t === 'draft') {
    if (!me.host) return;
    sendText(peer.ws, { t: 'draft', draft: msg.draft });
    return;
  }
  if (msg.t === 'again') {
    sendText(peer.ws, { t: 'again' });
    if (!me.host) sendText(me.ws, { t: 'again-ok' });
  }
}

function readFrames(ws, data) {
  ws.buf = Buffer.concat([ws.buf, data]);
  while (ws.buf.length >= 2) {
    const b0 = ws.buf[0];
    const b1 = ws.buf[1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (ws.buf.length < 4) return;
      len = ws.buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (ws.buf.length < 10) return;
      const big = ws.buf.readBigUInt64BE(2);
      if (big > BigInt(1 << 20)) { ws.destroy(); return; }
      len = Number(big);
      offset = 10;
    }
    if (len > 1 << 20) { ws.destroy(); return; }
    const maskLen = masked ? 4 : 0;
    if (ws.buf.length < offset + maskLen + len) return;
    let payload = ws.buf.slice(offset + maskLen, offset + maskLen + len);
    if (masked) {
      const mask = ws.buf.slice(offset, offset + 4);
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    ws.buf = ws.buf.slice(offset + maskLen + len);
    if (opcode === 0x8) { leave(ws); ws.end(); return; }
    if (opcode === 0x9) {
      const pong = Buffer.concat([Buffer.from([0x8a, payload.length]), payload]);
      ws.write(pong);
      continue;
    }
    if (opcode === 0x1) {
      try { onMessage(ws, JSON.parse(payload.toString('utf8'))); } catch (err) { /* ignore bad json */ }
    }
  }
}

function serveStatic(req, res) {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  const rel = urlPath === '/' ? '/index.html' : urlPath;
  const file = path.normalize(path.join(ROOT, rel));
  if (!file.startsWith(ROOT)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  fs.readFile(file, function (err, body) {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    const ext = path.extname(file);
    const type = ext === '.html' ? 'text/html; charset=utf-8'
      : ext === '.js' ? 'text/javascript; charset=utf-8'
      : ext === '.css' ? 'text/css; charset=utf-8'
      : ext === '.png' ? 'image/png'
      : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(body);
  });
}

const server = http.createServer(serveStatic);
server.on('upgrade', function (req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.url || '').split('?')[0] !== '/ws') {
    socket.destroy();
    return;
  }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  socket.buf = Buffer.alloc(0);
  socket.roomCode = null;
  socket.on('data', function (data) { readFrames(socket, data); });
  socket.on('close', function () { leave(socket); });
  socket.on('error', function () { leave(socket); });
});

server.listen(PORT, '0.0.0.0', function () {
  console.log('向日防线房间服务器 http://0.0.0.0:' + PORT);
});
