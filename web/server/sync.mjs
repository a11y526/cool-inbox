// 학교 PC → 휴대폰 보내기.
// 휴대폰마다 우편함이 하나씩 있다. 1분마다(쿨메신저 쪽지 파일이 바뀌면 바로):
//   1) 휴대폰이 보낸 것(up) 확인: 연결 인사, 첨부 요청, 전체 다시 받기
//   2) 아직 안 보낸 쪽지를 암호화해서 넣기(down)
//   3) 연결한 뒤에 온 쪽지의 첨부는 자동으로, 그 전 쪽지의 첨부는 휴대폰이 요청할 때 보내기
import fs from 'node:fs';
import path from 'node:path';
import { createBox, itemName, newPairing, packFile, packJson, pairingLink, relayClient, seal, open, unpack } from '../shared/box.mjs';
import { attachmentPath, findDb, getBody, listMessages } from './cool.mjs';
import { driveIndex } from './drive.mjs';

const BATCH = 80; // 쪽지 묶음 크기
const MAX_FILE = 24 * 1024 * 1024; // 이보다 큰 첨부는 보내지 않는다(중계 서버 한도 25MiB에서 암호화·포장 여유를 뺀 것)
const PENDING_MS = 30 * 60 * 1000; // QR을 30분 안에 안 찍으면 그 연결은 버린다
// 연결 전에 온 쪽지의 첨부도 컴퓨터가 꺼져 있을 때 열 수 있게 미리 보낸다(최근 것부터 조금씩)
const BACKFILL_MS = 365 * 24 * 3600 * 1000; // 최근 1년치
const BACKFILL_PER_RUN = 20 * 1024 * 1024; // 1분에 20MB까지
const BACKFILL_PER_DAY = 150; // 하루에 이만큼까지 (중계 서버 KV 무료 하루 쓰기 한도를 지킨다)
const BACKLOG_MAX = 300 * 1024 * 1024; // 휴대폰이 아직 안 받아 간 것이 이만큼 쌓이면 잠시 멈춘다
const DRIVE_EVERY = 10 * 60 * 1000; // 구글 드라이브 백업 확인 간격
// 첨부를 올리다 실패하면 다음 시도까지 기다린다: 2분, 4분, 8분 … 최대 6시간
// (예전에는 실패한 같은 파일을 1분마다 끝없이 다시 올렸다)
const retryAfter = n => Math.min(2 ** n * 60 * 1000, 6 * 3600 * 1000);

export function createSync({ relay, stateFile, log = () => {} }) {
  let state = { pairings: [] };
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* 처음 */ }
  state.pairings ||= [];
  const status = { running: false, lastRun: null, lastError: null };
  const save = () => {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile + '.tmp', JSON.stringify(state));
    fs.renameSync(stateFile + '.tmp', stateFile);
  };

  async function startPairing() {
    // 아직 안 찍은 연결은 하나만 둔다
    state.pairings = state.pairings.filter(p => p.pairedAt);
    const p = newPairing();
    await createBox(relay, p);
    const link = pairingLink(relay, p);
    // 휴대폰 열쇠는 QR에만 필요하다. 연결이 끝나면 지운다.
    state.pairings.push({ id: p.id, pcToken: p.pcToken, phoneToken: p.phoneToken, key: p.key, createdAt: Date.now(), pairedAt: null, device: null, sent: [], sentFiles: [], wanted: [], lastSync: null });
    save();
    return link;
  }

  async function removePairing(id) {
    const p = state.pairings.find(x => x.id === id);
    if (!p) return;
    try { await relayClient(relay, p.id, p.pcToken).destroy(); } catch (e) { log('destroy failed', e.message); }
    state.pairings = state.pairings.filter(x => x.id !== id);
    save();
  }

  async function handleUp(p, rc) {
    for (const it of await rc.list('up')) {
      try {
        const pkg = await unpack(await open(p.key, await rc.get('up', it.name)));
        const d = pkg.kind === 'json' ? pkg.data : null;
        if (d?.type === 'hello' && !p.pairedAt) {
          p.pairedAt = Date.now();
          p.device = String(d.device || '휴대폰').slice(0, 40);
          delete p.phoneToken;
        } else if (d?.type === 'hello') {
          p.device = String(d.device || p.device || '휴대폰').slice(0, 40);
        } else if (d?.type === 'file' && d.key != null && d.name) {
          const want = `${d.key}/${d.name}`;
          if (!p.wanted.includes(want)) p.wanted.push(want);
          if (p.fileFails) delete p.fileFails[want]; // 휴대폰에서 직접 누르면 기다리지 않고 바로 다시 해 본다
          p.sentFiles = p.sentFiles.filter(x => x !== want); // 다시 달라고 하면 다시 보낸다
        } else if (d?.type === 'resync') {
          p.sent = [];
          p.sentFiles = [];
          p.driveSent = [];
        }
      } catch (e) {
        log('bad up item', e.message);
      }
      await rc.del('up', it.name);
    }
  }

  async function sendMessages(p, rc, list) {
    const sent = new Set(p.sent);
    const todo = list.filter(m => !sent.has(m.key)).reverse(); // 오래된 것부터
    for (let i = 0; i < todo.length; i += BATCH) {
      const chunk = todo.slice(i, i + BATCH).map(m => ({ ...m, html: getBody(m.key) ?? '' }));
      await rc.put('down', itemName('m'), await seal(p.key, await packJson({ type: 'msgs', list: chunk }, true)));
      for (const m of chunk) p.sent.push(m.key);
      save();
    }
  }

  async function sendFile(p, rc, m, f) {
    const id = `${m.key}/${f.name}`;
    const fp = attachmentPath(m.key, f.name);
    let meta = { key: m.key, name: f.name };
    let bytes = new Uint8Array(0);
    if (!fp) {
      meta.missing = true;
      (p.missingFiles ||= []).includes(id) || p.missingFiles.push(id); // 나중에 학교 PC에 생기면 다시 보낸다
    } else {
      p.missingFiles = (p.missingFiles || []).filter(x => x !== id);
      const size = fs.statSync(fp).size;
      if (size > MAX_FILE) meta.tooBig = size;
      else bytes = new Uint8Array(fs.readFileSync(fp));
    }
    await rc.put('down', itemName('f'), await seal(p.key, packFile(meta, bytes)));
    p.sentFiles.push(id);
    p.wanted = p.wanted.filter(x => x !== id);
    if (p.fileFails) delete p.fileFails[id];
    save();
    return bytes.length;
  }

  /** sendFile과 같지만, 실패해도 다른 첨부·다음 단계는 계속 한다. 실패한 파일은 한동안 쉬었다가 다시 한다. */
  async function trySendFile(p, rc, m, f) {
    const id = `${m.key}/${f.name}`;
    const fail = p.fileFails?.[id];
    if (fail && Date.now() < fail.next) return 0;
    try {
      return await sendFile(p, rc, m, f);
    } catch (e) {
      if (e.status === 404 || e.status === 403) throw e; // 우편함이 없어짐: 위에서 처리
      const n = (fail?.n || 0) + 1;
      (p.fileFails ||= {})[id] = { n, next: Date.now() + retryAfter(n) };
      save();
      log('file failed', id, e.message);
      return 0;
    }
  }

  async function sendFiles(p, rc, list) {
    const done = new Set(p.sentFiles);
    const since = new Date(p.pairedAt - 24 * 3600 * 1000); // 연결 하루 전부터 온 쪽지의 첨부는 곧바로
    const old = []; // 그보다 앞선 1년치는 미리 보내기 후보
    for (const m of list) {
      for (const f of m.files) {
        const id = `${m.key}/${f.name}`;
        if (done.has(id)) {
          // 없다고 알렸던 첨부가 이제 학교 PC에 있으면(쿨메신저에서 내려받으면) 다시 보낸다
          if (p.missingFiles?.includes(id) && attachmentPath(m.key, f.name)) await trySendFile(p, rc, m, f);
          continue;
        }
        const fits = f.size == null || f.size <= MAX_FILE;
        if (p.wanted.includes(id) || (m.at && new Date(m.at) >= since && fits)) await trySendFile(p, rc, m, f);
        else if (fits && m.at && Date.now() - new Date(m.at) <= BACKFILL_MS) old.push([m, f]);
      }
    }
    if (!old.length) return;
    // 휴대폰이 오래 안 열려서 서버에 많이 쌓였으면 기다린다
    let backlog;
    try { backlog = (await rc.list('down')).reduce((n, it) => n + (it.size || 0), 0); } catch { return; } // 예전 중계 서버면 건너뛴다
    let budget = Math.min(BACKFILL_PER_RUN, BACKLOG_MAX - backlog);
    old.sort((a, b) => new Date(b[0].at) - new Date(a[0].at)); // 최근 것부터
    const today = new Date().toLocaleDateString('sv');
    if (p.backfillDay?.day !== today) p.backfillDay = { day: today, n: 0 };
    for (const [m, f] of old) {
      if (budget <= 0) break;
      if (p.backfillDay.n >= BACKFILL_PER_DAY) break;
      if (!attachmentPath(m.key, f.name)) continue; // 컴퓨터에 없는 파일은 휴대폰이 요청할 때 알려 준다
      const before = p.sentFiles.length;
      budget -= await trySendFile(p, rc, m, f);
      if (p.sentFiles.length > before) { p.backfillDay.n++; save(); }
    }
  }

  // 첨부가 구글 드라이브에 백업돼 있으면 그 파일 ID를 휴대폰에 알려 준다(휴대폰에 없는 첨부를 드라이브에서 바로 연다)
  let driveCheckedAt = 0;
  async function sendDriveIds(list) {
    const paired = state.pairings.filter(p => p.pairedAt);
    if (!paired.length || Date.now() - driveCheckedAt < DRIVE_EVERY) return;
    driveCheckedAt = Date.now();
    const todo = new Map(); // "key/name" → [m, f]
    for (const p of paired) {
      const done = new Set(p.driveSent ||= []);
      for (const m of list) for (const f of m.files) if (!done.has(`${m.key}/${f.name}`)) todo.set(`${m.key}/${f.name}`, [m, f]);
    }
    if (!todo.size) return;
    const lookup = driveIndex();
    if (!lookup) return;
    const found = new Map();
    try {
      for (const [id, [m, f]] of todo) {
        const fp = attachmentPath(m.key, f.name);
        const drive = fp && lookup(fp);
        if (drive) found.set(id, { key: m.key, name: f.name, drive });
      }
    } finally { lookup.close(); }
    if (!found.size) return;
    for (const p of paired) {
      const done = new Set(p.driveSent);
      const out = [...found].filter(([id]) => !done.has(id));
      if (!out.length) continue;
      const rc = relayClient(relay, p.id, p.pcToken);
      try {
        for (let i = 0; i < out.length; i += 500) {
          const chunk = out.slice(i, i + 500);
          await rc.put('down', itemName('d'), await seal(p.key, await packJson({ type: 'drive', list: chunk.map(([, v]) => v) }, true)));
          for (const [id] of chunk) p.driveSent.push(id);
          save();
        }
      } catch (e) { log('drive ids failed', e.message); }
    }
  }

  async function runOnce() {
    if (status.running) return;
    status.running = true;
    try {
      // 오래돼서 안 찍힌 연결 정리
      const now = Date.now();
      for (const p of state.pairings.filter(x => !x.pairedAt && now - x.createdAt > PENDING_MS)) await removePairing(p.id);
      if (!state.pairings.length) return;
      const res = listMessages();
      for (const p of state.pairings) {
        const rc = relayClient(relay, p.id, p.pcToken);
        try {
          await handleUp(p, rc);
          if (!p.pairedAt) continue;
          if (res.ok) {
            await sendMessages(p, rc, res.list);
            await sendFiles(p, rc, res.list);
          }
          p.lastSync = Date.now();
          p.error = null;
        } catch (e) {
          p.error = e.status === 404 ? 'no-box' : e.message;
          if (e.status === 404) state.pairings = state.pairings.filter(x => x !== p); // 휴대폰에서 연결을 끊음
          log('sync failed', p.id, e.message);
        }
        save();
      }
      status.lastError = res.ok ? null : res.error;
      if (res.ok) await sendDriveIds(res.list).catch(e => log('drive check failed', e.message));
    } catch (e) {
      status.lastError = e.message;
      log('sync error', e.message);
    } finally {
      status.running = false;
      status.lastRun = Date.now();
    }
  }

  // 쿨메신저 쪽지 파일이 바뀌면 곧바로 보낸다
  let watcher = null, soon = null;
  function watch() {
    const db = findDb();
    if (!db || watcher) return;
    try {
      watcher = fs.watch(path.dirname(db), () => { clearTimeout(soon); soon = setTimeout(runOnce, 3000); });
    } catch { /* 감시가 안 되면 1분마다 확인으로 충분 */ }
  }

  function start(intervalMs = 60_000) {
    watch();
    runOnce();
    setInterval(() => { watch(); runOnce(); }, intervalMs);
    // QR을 띄워 둔 동안에는 휴대폰 인사를 3초마다 확인한다
    setInterval(() => { if (state.pairings.some(p => !p.pairedAt)) runOnce(); }, 3000);
  }

  function summary() {
    return {
      dbFound: !!findDb(),
      lastRun: status.lastRun,
      lastError: status.lastError,
      phones: state.pairings.filter(p => p.pairedAt).map(p => ({ id: p.id, device: p.device, pairedAt: p.pairedAt, lastSync: p.lastSync, sent: p.sent.length, error: p.error || null })),
      pending: state.pairings.filter(p => !p.pairedAt && p.phoneToken).map(p => ({ id: p.id, createdAt: p.createdAt, link: pairingLink(relay, p) }))[0] || null,
    };
  }

  return { startPairing, removePairing, runOnce, start, summary };
}
