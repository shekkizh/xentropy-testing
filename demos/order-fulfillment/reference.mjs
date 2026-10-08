// Bounded native RESP2 Streams simulator, not a Valkey distribution.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const options = Object.fromEntries(Array.from({ length: process.argv.slice(2).length / 2 }, (_, index) => process.argv.slice(2 + index * 2, 4 + index * 2)));
const host = options['--host'] ?? '127.0.0.1';
const port = Number(options['--port']);
const directory = options['--state-dir'];
if (!directory || !Number.isInteger(port)) throw new Error('Usage: node reference.mjs --host HOST --port PORT --state-dir DIRECTORY');
fs.mkdirSync(directory, { recursive: true });
const db = new DatabaseSync(path.join(directory, 'streams.sqlite'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
  CREATE TABLE IF NOT EXISTS streams(name TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS entries(seq INTEGER PRIMARY KEY AUTOINCREMENT,stream TEXT,id TEXT,fields TEXT);
  CREATE TABLE IF NOT EXISTS groups(stream TEXT,name TEXT,cursor INTEGER,PRIMARY KEY(stream,name));
  CREATE TABLE IF NOT EXISTS pending(stream TEXT,name TEXT,seq INTEGER,owner TEXT,delivered INTEGER,count INTEGER,PRIMARY KEY(stream,name,seq));`);
class Simple { constructor(value) { this.value = value; } }
function encode(value) {
  if (value instanceof Simple) return Buffer.from(`+${value.value}\r\n`);
  if (value instanceof Error) return Buffer.from(`-${value.message.replace(/[\r\n]/g, ' ')}\r\n`);
  if (value === null) return Buffer.from('*-1\r\n');
  if (Number.isInteger(value)) return Buffer.from(`:${value}\r\n`);
  if (Array.isArray(value)) return Buffer.concat([Buffer.from(`*${value.length}\r\n`), ...value.map(encode)]);
  const bytes = Buffer.from(String(value));
  return Buffer.concat([Buffer.from(`$${bytes.length}\r\n`), bytes, Buffer.from('\r\n')]);
}
function parse(buffer) {
  const end = buffer.indexOf('\r\n');
  if (end < 0) return null;
  if (buffer[0] !== 42) throw new Error('ERR expected RESP array');
  const count = Number(buffer.toString('ascii', 1, end));
  if (!Number.isInteger(count) || count < 1 || count > 256) throw new Error('ERR argument count limit');
  let offset = end + 2;
  const values = [];
  for (let index = 0; index < count; index++) {
    const next = buffer.indexOf('\r\n', offset);
    if (next < 0) return null;
    if (buffer[offset] !== 36) throw new Error('ERR expected bulk string');
    const size = Number(buffer.toString('ascii', offset + 1, next));
    if (!Number.isInteger(size) || size < 0 || size > 1048576) throw new Error('ERR bulk length limit');
    offset = next + 2;
    if (buffer.length < offset + size + 2) return null;
    if (buffer.toString('ascii', offset + size, offset + size + 2) !== '\r\n') throw new Error('ERR invalid bulk terminator');
    values.push(buffer.toString('utf8', offset, offset + size));
    offset += size + 2;
  }
  return [values, offset];
}
function run(sql, ...values) { return db.prepare(sql).run(...values); }
function get(sql, ...values) { return db.prepare(sql).get(...values); }
function all(sql, ...values) { return db.prepare(sql).all(...values); }
function group(stream, name) {
  const row = get('SELECT cursor FROM groups WHERE stream=? AND name=?', stream, name);
  if (!row) throw new Error('NOGROUP No such consumer group');
  return row.cursor;
}
function entry(row) { return [row.id, JSON.parse(row.fields)]; }
function execute(a) {
  const cmd = a[0].toUpperCase(), now = Date.now();
  if (cmd === 'PING' && a.length === 1) return new Simple('PONG');
  if (cmd === 'XADD' && a.length >= 5 && a.length % 2 === 1 && a[2] === '*') {
    const stream = a[1];
    run('INSERT OR IGNORE INTO streams VALUES (?)', stream);
    const row = run('INSERT INTO entries(stream,id,fields) VALUES (?, ?, ?)', stream, '', JSON.stringify(a.slice(3)));
    const id = `${row.lastInsertRowid}-0`;
    run('UPDATE entries SET id=? WHERE seq=?', id, row.lastInsertRowid);
    return id;
  }
  if (cmd === 'XGROUP' && a.length === 6 && a[1].toUpperCase() === 'CREATE' && a[4] === '0' && a[5].toUpperCase() === 'MKSTREAM') {
    const [stream, name] = a.slice(2, 4);
    if (get('SELECT 1 FROM groups WHERE stream=? AND name=?', stream, name)) throw new Error('BUSYGROUP Consumer Group name already exists');
    run('INSERT OR IGNORE INTO streams VALUES (?)', stream);
    run('INSERT INTO groups VALUES (?, ?, 0)', stream, name);
    return new Simple('OK');
  }
  if (cmd === 'XREADGROUP' && a.length === 9 && a[1].toUpperCase() === 'GROUP' && a[4].toUpperCase() === 'COUNT' && a[6].toUpperCase() === 'STREAMS' && a[8] === '>') {
    const [name, owner, count, stream] = [a[2], a[3], Number(a[5]), a[7]];
    if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error('ERR COUNT outside bounded contract');
    const cursor = group(stream, name);
    const rows = all('SELECT seq,id,fields FROM entries WHERE stream=? AND seq>? ORDER BY seq LIMIT ?', stream, cursor, count);
    if (!rows.length) return null;
    for (const row of rows) run('INSERT INTO pending VALUES (?, ?, ?, ?, ?, 1)', stream, name, row.seq, owner, now);
    run('UPDATE groups SET cursor=? WHERE stream=? AND name=?', rows.at(-1).seq, stream, name);
    return [[stream, rows.map(entry)]];
  }
  if (cmd === 'XPENDING' && a.length === 6 && a[3] === '-' && a[4] === '+') {
    const [stream, name] = a.slice(1, 3); group(stream, name);
    const count = Number(a[5]);
    if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error('ERR COUNT outside bounded contract');
    return all('SELECT e.id,p.owner,p.delivered,p.count FROM pending p JOIN entries e ON p.seq=e.seq WHERE p.stream=? AND p.name=? ORDER BY p.seq LIMIT ?', stream, name, count)
      .map(row => [row.id, row.owner, Math.max(0, now - row.delivered), row.count]);
  }
  if (cmd === 'XCLAIM' && a.length >= 6) {
    const [stream, name, owner, minimum] = [a[1], a[2], a[3], Number(a[4])]; group(stream, name);
    if (!Number.isInteger(minimum) || minimum < 0) throw new Error('ERR invalid min-idle-time');
    const rows = [];
    for (const id of a.slice(5)) {
      const row = get('SELECT e.seq,e.id,e.fields,p.delivered FROM pending p JOIN entries e ON p.seq=e.seq WHERE p.stream=? AND p.name=? AND e.id=?', stream, name, id);
      if (row && now - row.delivered >= minimum) {
        run('UPDATE pending SET owner=?,delivered=?,count=count+1 WHERE stream=? AND name=? AND seq=?', owner, now, stream, name, row.seq);
        rows.push(entry(row));
      }
    }
    return rows;
  }
  if (cmd === 'XACK' && a.length >= 4) {
    const [stream, name] = a.slice(1, 3); group(stream, name);
    let total = 0;
    for (const id of a.slice(3)) total += run('DELETE FROM pending WHERE stream=? AND name=? AND seq IN (SELECT seq FROM entries WHERE stream=? AND id=?)', stream, name, stream, id).changes;
    return total;
  }
  if (cmd === 'XLEN' && a.length === 2) return get('SELECT count(*) AS n FROM entries WHERE stream=?', a[1]).n;
  throw new Error('ERR command or arguments outside order-demo contract');
}
const server = net.createServer(socket => {
  let buffer = Buffer.alloc(0);
  socket.on('error', () => {});
  socket.on('data', chunk => {
    if (buffer.length + chunk.length > 2097152) { socket.end(encode(new Error('ERR frame buffer limit'))); return; }
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      let parsed;
      try { parsed = parse(buffer); }
      catch (error) { socket.end(encode(error)); return; }
      if (!parsed) return;
      buffer = buffer.subarray(parsed[1]);
      let result;
      db.exec('BEGIN IMMEDIATE');
      try { result = execute(parsed[0]); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); result = error; }
      socket.write(encode(result)); // Commit before acknowledging mutations or delivery.
    }
  });
});
server.listen(port, host, () => console.log(JSON.stringify({ event: 'ready', host, port })));
