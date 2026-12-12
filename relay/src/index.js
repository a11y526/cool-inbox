// 쿨메신저 쪽지함 중계 서버 (Cloudflare Worker + D1 + KV).
//
// 학교 PC와 휴대폰 사이의 "우편함"만 맡는다.
// - 오가는 내용은 전부 PC·휴대폰에서 암호화된 상태로만 들어온다. 서버는 열쇠가 없어서 읽을 수 없다.
// - 휴대폰이 받아 가면 바로 지운다(DELETE). 받아 가지 않은 것만 잠시 남는다.
//
// 우편함 하나 = PC 하나 ↔ 휴대폰 하나. 방향은 둘:
//   down: PC → 휴대폰 (쪽지, 첨부)      쓰기 = PC 열쇠,   읽기·지우기 = 휴대폰 열쇠
//   up:   휴대폰 → PC (연결 인사, 첨부 요청)  쓰기 = 휴대폰 열쇠, 읽기·지우기 = PC 열쇠
//
// API (모두 /r/ 아래):
//   POST   /r/box                       { id, pcHash, phoneHash }  우편함 만들기 (PC가 연결할 때)
//   GET    /r/box/:id/:dir              쌓인 것 목록  [{ name, size }] (양쪽 다)
//   PUT    /r/box/:id/:dir/:name        넣기 (암호화된 바이트)
//   GET    /r/box/:id/:dir/:name        꺼내기
//   DELETE /r/box/:id/:dir/:name        지우기
//   DELETE /r/box/:id                   우편함 통째로 지우기 (연결 끊기)
// 열쇠는 Authorization: Bearer <token>. 서버에는 열쇠의 SHA-256만 저장한다.
//
// 저장: 목록(이름·크기)은 D1 items, 내용은 KV(FILES)에 "<우편함>/<방향>/<이름>"으로 둔다.
// KV는 바이트를 그대로 흘려보내서 CPU를 거의 쓰지 않는다. (예전처럼 D1 BLOB에 담으면
// D1이 숫자 배열로 돌려줘서, 큰 첨부 하나에 무료 요금제 CPU 한도(10ms)를 훌쩍 넘었다.)
// 예전에 D1 chunks에 담긴 것은 꺼낼 때만 읽어 주고, 새로 넣는 것은 모두 KV로 간다.
// KV는 값 하나가 25MiB까지이고, 다른 지역에서 넣은 것이 보이기까지 길게는 1분쯤 걸린다.

const MAX_ITEM = 25 * 1024 * 1024; // 한 번에 25MiB까지 (KV 값 하나의 한도)
const MAX_ITEMS = 5000; // 한 방향에 쌓일 수 있는 최대 개수
const ID_RE = /^[A-Za-z0-9_-]{22,64}$/;
const LEGACY_MAX = 256 * 1024; // 예전 방식(D1)으로 담긴 첨부는 이 크기까지만 꺼내 준다
const SMALL_MAX = 64 * 1024;
const NAME_RE = /^[A-Za-z0-9_.-]{1,80}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors } });
const err = (status, error) => json({ error }, status);

async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function loadMeta(env, id) {
  const r = await env.DB.prepare('SELECT pc_hash AS pcHash, phone_hash AS phoneHash FROM boxes WHERE id = ?').bind(id).first();
  return r || null;
}

/** 이 요청이 dir 방향에 대해 할 수 있는 일: 'write' | 'read' | null */
async function role(req, meta, dir) {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const h = await sha256hex(token);
  const isPc = timingSafeEqual(h, meta.pcHash);
  const isPhone = timingSafeEqual(h, meta.phoneHash);
  if (dir === 'down') return isPc ? 'write' : isPhone ? 'read' : null;
  if (dir === 'up') return isPhone ? 'write' : isPc ? 'read' : null;
  if (dir === '*') return isPc || isPhone ? 'owner' : null;
  return null;
}

async function listItems(env, box, dir) {
  const r = await env.DB.prepare('SELECT name, size FROM items WHERE box = ? AND dir = ? ORDER BY name LIMIT ?').bind(box, dir, MAX_ITEMS).all();
  return r.results;
}
const fileKey = (box, dir, name) => `${box}/${dir}/${name}`;
const HEX=new Uint8Array(128);for(let i=0;i<10;i++)HEX[48+i]=i;for(let i=0;i<6;i++){HEX[65+i]=10+i;HEX[97+i]=10+i;}
async function readChunks(env,box,dir,name,size){const rows=(await env.DB.prepare('SELECT hex(data) AS h FROM chunks WHERE box = ? AND dir = ? AND name = ? ORDER BY idx').bind(box,dir,name).all()).results;if(!rows.length)return null;const out=new Uint8Array(size);let off=0;for(const{h}of rows){const n=Math.min(h.length>>1,size-off);for(let i=0;i<n;i++)out[off+i]=(HEX[h.charCodeAt(2*i)]<<4)|HEX[h.charCodeAt(2*i+1)];off+=n;}return out;}
const bytesResponse=out=>new Response(out,{headers:{'Content-Type':'application/octet-stream','Cache-Control':'no-store',...cors}});

/** 목록과 내용(KV, 예전 방식의 D1 chunks)을 지운다 */
async function removeItem(env, box, dir, name) {
  const inD1 = await env.DB.prepare('SELECT 1 FROM chunks WHERE box = ? AND dir = ? AND name = ? LIMIT 1').bind(box, dir, name).first();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM items WHERE box = ? AND dir = ? AND name = ?').bind(box, dir, name),
    env.DB.prepare('DELETE FROM chunks WHERE box = ? AND dir = ? AND name = ?').bind(box, dir, name), // 예전 방식으로 담긴 것
  ]);
  if (!inD1) await env.FILES.delete(fileKey(box, dir, name));
}

/** 우편함의 KV 내용을 모두 지운다 (목록은 D1 items에 있으니 그걸 보고 지운다: KV list는 하루 횟수가 적다) */
async function removeBoxFiles(env, box) {
  const rows = (await env.DB.prepare('SELECT i.dir, i.name FROM items i WHERE i.box = ? AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.box = i.box AND c.dir = i.dir AND c.name = i.name)').bind(box).all()).results;
  for (const r of rows) await env.FILES.delete(fileKey(box, r.dir, r.name));
}

async function handleApi(req, env, parts) {
  // parts: ['r','box', id?, dir?, name?]
  if (parts[1] !== 'box') return err(404, 'unknown');

  if (req.method === 'POST' && parts.length === 2) {
    const body = await req.json().catch(() => null);
    if (!body || !ID_RE.test(body.id || '') || !HASH_RE.test(body.pcHash || '') || !HASH_RE.test(body.phoneHash || '')) return err(400, 'bad-request');
    const r = await env.DB.prepare('INSERT OR IGNORE INTO boxes (id, pc_hash, phone_hash, created_at) VALUES (?, ?, ?, ?)')
      .bind(body.id, body.pcHash, body.phoneHash, Date.now()).run();
    if (!r.meta.changes) return err(409, 'exists');
    return json({ ok: true }, 201);
  }

  const id = parts[2];
  if (!ID_RE.test(id || '')) return err(400, 'bad-id');
  const meta = await loadMeta(env, id);
  if (!meta) return err(404, 'no-box');

  // 우편함 통째로 지우기
  if (req.method === 'DELETE' && parts.length === 3) {
    if (!(await role(req, meta, '*'))) return err(403, 'forbidden');
    await removeBoxFiles(env, id);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM chunks WHERE box = ?').bind(id),
      env.DB.prepare('DELETE FROM items WHERE box = ?').bind(id),
      env.DB.prepare('DELETE FROM boxes WHERE id = ?').bind(id),
    ]);
    return json({ ok: true });
  }

  const dir = parts[3];
  if (dir !== 'down' && dir !== 'up') return err(400, 'bad-dir');
  const can = await role(req, meta, dir);
  if (!can) return err(403, 'forbidden');
  if (parts.length === 4 && req.method === 'GET') {
    // 넣는 쪽도 목록(이름·크기)은 볼 수 있다: 상대가 아직 안 받아 간 양을 알아야 너무 많이 쌓지 않는다
    return json({ items: await listItems(env, id, dir) });
  }

  const name = parts[4];
  if (parts.length !== 5 || !NAME_RE.test(name || '')) return err(400, 'bad-name');

  if (req.method === 'PUT') {
    if (can !== 'write') return err(403, 'forbidden');
    const len = Number(req.headers.get('Content-Length') || 0);
    if (!len || len > MAX_ITEM) return err(413, 'too-large');
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM items WHERE box = ? AND dir = ?').bind(id, dir).first('n');
    if (count >= MAX_ITEMS) return err(507, 'box-full');
    if (!req.body) return err(400, 'empty');
    if (len <= SMALL_MAX) { // 작은 것은 D1에 담는다 (KV 무료 하루 쓰기 한도를 아낀다)
      const buf = await req.arrayBuffer();
      if (buf.byteLength !== len) return err(400, 'bad-length');
      await env.DB.batch([
        env.DB.prepare('DELETE FROM items WHERE box = ? AND dir = ? AND name = ?').bind(id, dir, name),
        env.DB.prepare('DELETE FROM chunks WHERE box = ? AND dir = ? AND name = ?').bind(id, dir, name),
        env.DB.prepare('INSERT INTO chunks (box, dir, name, idx, data) VALUES (?, ?, ?, 0, ?)').bind(id, dir, name, buf),
        env.DB.prepare('INSERT INTO items (box, dir, name, size, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, dir, name, len, Date.now()),
      ]);
      return json({ ok: true }, 201);
    }
    await env.DB.batch([ // 같은 이름으로 다시 보내면 덮어쓴다 (KV는 put이 덮어쓴다)
      env.DB.prepare('DELETE FROM items WHERE box = ? AND dir = ? AND name = ?').bind(id, dir, name),
      env.DB.prepare('DELETE FROM chunks WHERE box = ? AND dir = ? AND name = ?').bind(id, dir, name),
    ]);
    // 내용은 메모리에 모으지 않고 KV로 바로 흘려보낸다
    await env.FILES.put(fileKey(id, dir, name), req.body);
    // 내용을 다 넣은 뒤에 목록에 올린다: 받는 쪽이 반쯤 들어간 꾸러미를 보지 않게
    await env.DB.prepare('INSERT INTO items (box, dir, name, size, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, dir, name, len, Date.now()).run();
    return json({ ok: true }, 201);
  }
  if (req.method === 'GET') {
    if (can !== 'read') return err(403, 'forbidden');
    const item = await env.DB.prepare('SELECT size FROM items WHERE box = ? AND dir = ? AND name = ?').bind(id, dir, name).first();
    if (!item) return err(404, 'no-item');
    if (item.size <= SMALL_MAX) { const small = await readChunks(env, id, dir, name, item.size); if (small) return bytesResponse(small); }
    const body = await env.FILES.get(fileKey(id, dir, name), 'stream');
    if (body) return new Response(body, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(item.size), 'Cache-Control': 'no-store', ...cors } });
    const legacy = await env.DB.prepare('SELECT 1 FROM chunks WHERE box = ? AND dir = ? AND name = ? LIMIT 1').bind(id, dir, name).first();
    // 목록에는 있는데 KV에 아직 안 보임: 다른 지역에서 막 넣은 것. 잠시 뒤 다시 받으면 된다.
    if (!legacy) return err(503, 'not-ready');
    // 예전 방식(D1 chunks)으로 담긴 것. 큰 첨부(f-)는 꺼내다가 CPU 한도에 걸리므로 410으로 알려 준다
    // (휴대폰은 410을 받으면 그 꾸러미를 지우고, 첨부는 누를 때 학교 PC에 다시 요청한다).
    // 쪽지 묶음은 버리면 안 되므로 그대로 꺼내 본다.
    if (name.startsWith('f-') && item.size > LEGACY_MAX) return err(410, 'legacy-too-big');
    return bytesResponse(await readChunks(env, id, dir, name, item.size));
  }
  if (req.method === 'DELETE') {
    if (can !== 'read') return err(403, 'forbidden');
    await removeItem(env, id, dir, name);
    return json({ ok: true });
  }
  return err(405, 'method');
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] === 'r') {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      try {
        return await handleApi(req, env, parts);
      } catch (e) {
        return err(500, 'server');
      }
    }
    // 안드로이드 앱 내려받기 (학교 PC 화면의 1단계 QR)
    if (url.pathname === '/android') {
      return Response.redirect('https://github.com/a11y526/cool-inbox/releases/download/android/CoolInbox-Android.apk', 302);
    }
    // 그 밖의 주소는 휴대폰 웹앱 화면 파일
    return env.ASSETS.fetch(req);
  },
};
