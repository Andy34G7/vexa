/**
 * neu-meet patch: the video upload against a local server. A stalled meeting-api fails the upload after the
 * idle timeout (it runs while the bot is still in the call), and the upload never deletes the file.
 * In pieces (startParts): what is on disk goes up while the file grows, a piece the server refuses goes again with
 * the next, and upload() sends the rest; the pieces the server accepted join into the file.
 * No ffmpeg, no meeting-api. Run: npx tsx src/video-recording.test.ts
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import { VideoRecordingService } from './video-recording';

let failed = 0;
const check = (name: string, cond: boolean, detail = '') => {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond ? '' : '  — ' + detail}`);
  if (!cond) failed++;
};

/** A server that reads the body and answers with status, or never answers (null). */
async function server(status: number | null) {
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { if (status !== null) res.writeHead(status).end('ok'); });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return { srv, url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/upload` };
}

/** A server that keeps what each upload carried (the metadata, the file's bytes), answers with status() after
 *  delay() ms, and counts how many uploads were in flight at once. */
async function collector(status: () => number, delay: () => number = () => 0) {
  const got: { meta: any; data: Buffer; status: number }[] = [];
  const flight = { now: 0, most: 0 };
  const srv = http.createServer((req, res) => {
    flight.most = Math.max(flight.most, ++flight.now);
    const bufs: Buffer[] = [];
    req.on('data', (b: Buffer) => bufs.push(b));
    req.on('end', () => setTimeout(() => {
      const body = Buffer.concat(bufs);
      const boundary = '\r\n--' + /boundary=(.+)$/.exec(String(req.headers['content-type']))![1];
      const metaAt = body.indexOf('\r\n\r\n') + 4;
      const fileAt = body.indexOf('\r\n\r\n', body.indexOf('name="file"')) + 4;
      const answer = status();
      got.push({
        meta: JSON.parse(body.subarray(metaAt, body.indexOf(boundary, metaAt)).toString()),
        data: Buffer.from(body.subarray(fileAt, body.lastIndexOf(boundary))),
        status: answer,
      });
      flight.now--;
      res.writeHead(answer).end('ok');
    }, delay()));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return { srv, url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/upload`, got, flight };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000) {
  for (const t0 = Date.now(); !cond() && Date.now() - t0 < ms;) await sleep(10);
  return cond();
}

(async () => {
  const video = new VideoRecordingService(0, `test-${process.pid}`);
  fs.writeFileSync(video.getFilePath(), Buffer.alloc(1024));
  try {
    let s = await server(null);
    const t0 = Date.now();
    const err = await video.upload(s.url, 'x', 200).then(() => null, (e: Error) => e);
    s.srv.closeAllConnections(); s.srv.close();
    check('stalled server: rejects after the idle timeout', !!err && /stalled/.test(err.message) && Date.now() - t0 < 5_000, String(err));
    check('stalled server: the file is kept', fs.existsSync(video.getFilePath()));
    s = await server(503);
    check('5xx: rejects, file kept', await video.upload(s.url, 'x', 200).then(() => false, () => true) && fs.existsSync(video.getFilePath()));
    s.srv.close();
    s = await server(200);
    check('2xx: resolves', await video.upload(s.url, 'x', 200).then(() => true, () => false));
    s.srv.close();
    // a reply cut off after its headers: neither 'end' nor a request error
    const cut = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => { res.writeHead(200); res.flushHeaders(); setTimeout(() => req.socket.destroy(), 20); });
    });
    await new Promise<void>((r) => cut.listen(0, '127.0.0.1', () => r()));
    const t1 = Date.now();
    const cutErr = await video.upload(`http://127.0.0.1:${(cut.address() as AddressInfo).port}/upload`, 'x', 5_000)
      .then(() => null, (e: Error) => e);
    cut.close();
    check('reply cut off after its headers: rejects at once, not at the idle timeout', !!cutErr && Date.now() - t1 < 2_000, String(cutErr));
  } finally {
    await video.cleanup();
  }

  const parts = new VideoRecordingService(0, `test-parts-${process.pid}`);
  const file = parts.getFilePath();
  fs.writeFileSync(file, crypto.randomBytes(1000));
  let answer = 200, slow = 0;
  const c = await collector(() => answer, () => slow);
  const accepted = () => c.got.filter((g) => g.status === 200);
  try {
    const t0 = Date.now();
    parts.startParts(c.url, 'x', 300);
    await sleep(80);
    check('pieces: none before half an interval (the audio\'s first chunk has that moment to itself)', c.got.length === 0);
    check('pieces: then what is on disk goes up', await until(() => c.got.length === 1) && c.got[0].data.length === 1000
      && Date.now() - t0 >= 140, `after ${Date.now() - t0} ms`);
    await sleep(450);
    check('pieces: nothing new on disk, nothing sent', c.got.length === 1);
    answer = 503;
    fs.appendFileSync(file, crypto.randomBytes(500));
    check('pieces: the next one is sent, and refused', await until(() => c.got.length >= 2));
    fs.appendFileSync(file, crypto.randomBytes(300));
    answer = 200;
    check('pieces: it goes again, with what came after it', await until(() => accepted().length === 2)
      && accepted()[1].data.length === 800 && accepted()[1].meta.chunk_seq === 1, JSON.stringify(c.got.map((g) => [g.status, g.meta.chunk_seq, g.data.length])));
    // a meeting-api that takes longer than the interval: pieces don't pile up behind it, and upload() lets the one
    // on its way land before it sends the rest
    slow = 700;
    fs.appendFileSync(file, crypto.randomBytes(400));
    check('pieces: a slow one is on its way', await until(() => c.flight.now === 1));
    fs.appendFileSync(file, crypto.randomBytes(200));
    await sleep(450);  // more than an interval later: no second piece behind the slow one
    check('pieces: no second one behind it', c.flight.now === 1 && c.flight.most === 1, `in flight ${c.flight.now}, most ${c.flight.most}`);
    slow = 0;
    await parts.upload(c.url, 'x', 2000);
    const sent = c.got.length, last = accepted()[accepted().length - 1];
    check('pieces: upload() sends the rest after the slow one landed', accepted().length === 4 && c.flight.most === 1
      && accepted()[2].data.length === 400 && last.data.length === 200, JSON.stringify(c.got.map((g) => [g.status, g.meta.chunk_seq, g.data.length])));
    check('pieces: the accepted ones join into the file, byte for byte', Buffer.concat(accepted().map((g) => g.data)).equals(fs.readFileSync(file)));
    check('pieces: chunk_seq counts up from 0 without a gap', accepted().every((g, i) => g.meta.chunk_seq === i));
    check('pieces: only the last is final', accepted().every((g, i, all) => g.meta.is_final === (i === all.length - 1)));
    check('pieces: all are the video file', c.got.every((g) => g.meta.media_type === 'video' && g.meta.format === 'webm'));
    fs.appendFileSync(file, crypto.randomBytes(100));
    await sleep(450);
    check('pieces: none after upload(), whatever is written later', c.got.length === sent);
  } finally {
    c.srv.close();
    await parts.cleanup();
  }
  if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nvideo-recording upload: all checks passed');
})();
