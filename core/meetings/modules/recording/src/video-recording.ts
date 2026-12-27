import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import http from 'http';
import https from 'https';
import { log } from './log';

/**
 * Hardware acceleration modes for video encoding.
 * Controlled via VIDEO_HWACCEL env var (default: 'none').
 *   none  — software encoding (libvpx-vp9 → webm). Works everywhere.
 *   vaapi — Intel iGPU / AMD via VA-API (h264_vaapi → mp4). Requires /dev/dri passthrough.
 *   nvenc — NVIDIA via NVENC (h264_nvenc → mp4). Requires nvidia runtime.
 */
export type VideoHwAccel = 'none' | 'vaapi' | 'nvenc';

/**
 * VideoRecordingService captures the Xvfb display using ffmpeg x11grab and
 * encodes to a video file. This works uniformly across Google Meet, Teams,
 * and Zoom Web since all three render into the same virtual display.
 *
 * Usage:
 *   const svc = new VideoRecordingService(meetingId, sessionUid);
 *   svc.start();
 *   // ... meeting runs ...
 *   await svc.stop();
 *   await svc.upload(uploadUrl, token);
 *   await svc.cleanup();
 */
export class VideoRecordingService {
  private filePath: string;
  private format: string;
  private ffmpegProcess: ChildProcess | null = null;
  private isRunning = false;
  private startTime = 0;
  private display: string;
  private hwaccel: VideoHwAccel;
  private encodeH264: boolean;
  // neu-meet patch: the video goes up in pieces while the call runs (startParts), so a bot that is killed keeps what
  // it recorded until then. Before, the only upload was the whole file once the call was over.
  private uploadedBytes = 0;  // of the file, already at meeting-api
  private partSeq = 0;        // chunk_seq of the next piece
  private partTimer: NodeJS.Timeout | null = null;
  private partsOn = false;
  private partBusy: Promise<void> = Promise.resolve();  // the piece on its way, if any; never rejects

  constructor(
    private meetingId: number,
    private sessionUid: string,
  ) {
    this.display = process.env.DISPLAY || ':99';
    this.hwaccel = (process.env.VIDEO_HWACCEL || 'none').toLowerCase() as VideoHwAccel;
    this.encodeH264 = process.env.ENCODE_H264 === 'true';
    this.format = (this.hwaccel === 'none' && !this.encodeH264) ? 'webm' : 'mp4';
    this.filePath = path.join('/tmp', `video_recording_${meetingId}_${sessionUid}.${this.format}`);
  }

  start(): void {
    if (this.isRunning) {
      log('[VideoRecording] Already running');
      return;
    }

    const args = this.buildFfmpegArgs();
    log(`[VideoRecording] Starting ffmpeg (hwaccel=${this.hwaccel}): ffmpeg ${args.join(' ')}`);

    this.ffmpegProcess = spawn('ffmpeg', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.isRunning = true;
    this.startTime = Date.now();

    this.ffmpegProcess.stderr?.on('data', (data: Buffer) => {
      // ffmpeg writes progress to stderr; only log errors
      const text = data.toString().trim();
      if (text.includes('Error') || text.includes('error') || text.includes('failed')) {
        log(`[VideoRecording] ffmpeg: ${text}`);
      }
    });

    this.ffmpegProcess.on('exit', (code) => {
      this.isRunning = false;
      log(`[VideoRecording] ffmpeg exited with code ${code}`);
    });

    this.ffmpegProcess.on('error', (err) => {
      this.isRunning = false;
      log(`[VideoRecording] ffmpeg spawn error: ${err.message}`);
    });
  }

  /**
   * Stop recording. Sends SIGTERM to ffmpeg which finalizes the output file
   * before exiting. Returns the path to the recorded file.
   */
  stop(): Promise<string> {
    if (!this.ffmpegProcess || !this.isRunning) {
      return Promise.resolve(this.filePath);
    }

    return new Promise((resolve) => {
      const onExit = () => {
        clearTimeout(forceKillTimer);
        log('[VideoRecording] ffmpeg stopped gracefully');
        resolve(this.filePath);
      };

      this.ffmpegProcess!.once('exit', onExit);

      // SIGTERM tells ffmpeg to flush and finalize the output file
      this.ffmpegProcess!.kill('SIGTERM');

      // Force kill after 15 seconds if it doesn't exit cleanly
      const forceKillTimer = setTimeout(() => {
        log('[VideoRecording] ffmpeg did not exit in time, sending SIGKILL');
        this.ffmpegProcess?.kill('SIGKILL');
        resolve(this.filePath);
      }, 15000);
    });
  }

  /**
   * Upload the video file to the meeting-api upload endpoint.
   * Sends media_type: "video" so meeting-api stores it as a video MediaFile.
   */
  // neu-meet patch: idleMs bounds a stalled upload (it runs while the bot is still in the call). It also runs while
  // meeting-api works on its reply after the whole body is sent, so a slower reply reads as a failed upload (the bot
  // keeps a copy the server may also store): raise it if meeting-api ever writes to remote storage inside the request
  async upload(callbackUrl: string, token: string, idleMs = 120_000): Promise<void> {
    // neu-meet patch: the last piece. With no pieces sent before it (startParts not called, or an mp4), it is the
    // whole file, as before.
    this.partsOn = false;
    if (this.partTimer) {
      clearTimeout(this.partTimer);
      this.partTimer = null;
    }
    await this.partBusy;  // a piece on its way lands (or fails) first, so the rest follows it in order
    return this.uploadNext(callbackUrl, token, true, idleMs);
  }

  /**
   * neu-meet patch: every intervalMs, upload what ffmpeg has written since the last piece, as the next chunk of the
   * recording's video file (meeting-api joins a file's chunks in order, byte for byte). A piece that fails is sent
   * again with the next one (30 s without progress counts as failed). webm only: an mp4 has its index at the end, so the pieces of an unfinished one can't be
   * played. On a normal stop ffmpeg goes back and rewrites the header (duration, where the cues are), which is in a
   * piece already sent; the pieces still play, and whoever needs to seek remuxes the file (neu-meet does).
   */
  startParts(callbackUrl: string, token: string, intervalMs = 15_000): void {
    if (this.format !== 'webm' || this.partsOn) return;
    this.partsOn = true;
    // One piece at a time, the next one intervalMs after the last landed or failed. Pieces sent on a fixed beat would
    // queue up behind a stalled meeting-api, and upload() would wait for each of them on stop, one idle timeout apiece.
    const schedule = (delayMs: number) => {
      this.partTimer = setTimeout(() => {
        this.partBusy = this.uploadNext(callbackUrl, token, false, 30_000)
          .catch((e: Error) => log(`[VideoRecording] piece ${this.partSeq} not uploaded, it goes with the next: ${e.message}`))
          .then(() => { if (this.partsOn) schedule(intervalMs); });
      }, delayMs);
      this.partTimer.unref();
    };
    // The first piece half an interval in, so it never arrives together with the audio's first chunk (the recorder's
    // timeslice is the same 15 s). meeting-api creates the recording from whichever chunk comes first; two first
    // chunks at once each start their own and one file's chunk is stored under an id that is then dropped, so that
    // file has no header: unplayable for the whole call.
    schedule(intervalMs / 2);
  }

  /** neu-meet patch: the bytes after the last piece that arrived, as chunk partSeq. */
  private async uploadNext(callbackUrl: string, token: string, isFinal: boolean, idleMs = 120_000): Promise<void> {
    if (!fs.existsSync(this.filePath)) {
      log(`[VideoRecording] File not found for upload: ${this.filePath}`);
      return;
    }

    const from = this.uploadedBytes;
    const size = (await fs.promises.stat(this.filePath)).size;
    if (!isFinal && size <= from) return;  // nothing new; the last piece is sent even when empty (it closes the file)
    const fh = await fs.promises.open(this.filePath, 'r');
    let fileData: Buffer;
    try {
      const buf = Buffer.alloc(Math.max(0, size - from));
      fileData = buf.subarray(0, (await fh.read(buf, 0, buf.length, from)).bytesRead);
    } finally {
      await fh.close();
    }
    const chunkSeq = this.partSeq;
    const durationSeconds = (Date.now() - this.startTime) / 1000;

    log(`[VideoRecording] Uploading piece ${chunkSeq}${isFinal ? ' (last)' : ''}: ${fileData.length} bytes from ${from} (${durationSeconds.toFixed(1)}s) to ${callbackUrl}`);

    const boundary = `----VexaVideoRecording${Date.now()}`;
    const contentTypeMap: Record<string, string> = {
      webm: 'video/webm',
      mkv: 'video/x-matroska',
      mp4: 'video/mp4',
    };
    const fileContentType = contentTypeMap[this.format] || 'video/webm';

    const metadata = JSON.stringify({
      meeting_id: this.meetingId,
      session_uid: this.sessionUid,
      media_type: 'video',
      format: this.format,
      duration_seconds: durationSeconds,
      file_size_bytes: fileData.length,
      start_time_utc: this.startTime ? new Date(this.startTime).toISOString() : undefined,
      chunk_seq: chunkSeq,
      is_final: isFinal,
    });

    const parts: Buffer[] = [];
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/json\r\n\r\n`));
    parts.push(Buffer.from(metadata));
    parts.push(Buffer.from('\r\n'));
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="video.${this.format}"\r\nContent-Type: ${fileContentType}\r\n\r\n`));
    parts.push(fileData);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));

    const body = Buffer.concat(parts);

    return new Promise((resolve, reject) => {
      const url = new URL(callbackUrl);
      const transport = url.protocol === 'https:' ? https : http;
      const req = transport.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': body.length,
            'Authorization': `Bearer ${token}`,
          },
        },
        (res) => {
          let responseData = '';
          res.on('data', (chunk) => { responseData += chunk; });
          res.on('end', () => {
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              log(`[VideoRecording] Upload successful: ${res.statusCode}`);
              this.uploadedBytes = from + fileData.length;  // only now: a piece that failed is sent again
              this.partSeq = chunkSeq + 1;
              resolve();
            } else {
              log(`[VideoRecording] Upload failed: ${res.statusCode} - ${responseData}`);
              reject(new Error(`Video upload failed with status ${res.statusCode}: ${responseData}`));
            }
          });
          // neu-meet patch: a reply cut off after its headers ends with neither 'end' nor a request error. Unsettled,
          // the piece would block every later one and upload() on stop, and with it the bot's leaving.
          res.on('error', reject);
          res.on('close', () => reject(new Error('video upload: the reply was cut off')));
        }
      );
      req.on('error', (err) => {
        log(`[VideoRecording] Upload error: ${err.message}`);
        reject(err);
      });
      req.setTimeout(idleMs, () => req.destroy(new Error(`video upload stalled for ${idleMs} ms`)));
      req.write(body);
      req.end();
    });
  }

  /**
   * Mux an audio file into the video, producing a self-contained file.
   * Copies the video stream as-is and encodes audio (opus for webm, aac for mkv/mp4).
   * Replaces this.filePath with the muxed output.
   */
  /**
   * @param audioPath   Path to the finalized WAV file.
   * @param audioDelayMs  Delay (in ms) to apply to the audio stream.
   *   Positive = audio started later than video, so we pad silence at the start.
   *   This keeps audio and video in sync when they didn't start at the same time.
   */
  async muxAudio(audioPath: string, audioDelayMs: number = 0): Promise<void> {
    if (!fs.existsSync(this.filePath)) {
      log(`[VideoRecording] Video file not found for muxing: ${this.filePath}`);
      return;
    }
    if (!fs.existsSync(audioPath)) {
      log(`[VideoRecording] Audio file not found for muxing: ${audioPath}`);
      return;
    }

    const muxedPath = this.filePath.replace(`.${this.format}`, `_muxed.${this.format}`);
    const audioDelaySec = Math.max(0, audioDelayMs / 1000);

    // -itsoffset delays the audio input so it aligns with the video timeline.
    // Without this, audio that started later than video would play too early.
    const args = [
      '-y',
      '-i', this.filePath,
      ...(audioDelaySec > 0 ? ['-itsoffset', audioDelaySec.toFixed(3)] : []),
      '-i', audioPath,
      '-c:v', 'copy',
      // Copy audio stream when possible; WAV/PCM must be encoded for webm/mkv containers.
      '-c:a', audioPath.endsWith('.wav') ? (this.format === 'webm' ? 'libopus' : 'aac') : 'copy',
      '-shortest',
      muxedPath,
    ];

    log(`[VideoRecording] Muxing audio into video: ffmpeg ${args.join(' ')}`);

    return new Promise((resolve) => {
      const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      proc.stderr?.on('data', (data: Buffer) => { stderr += data.toString(); });
      proc.on('exit', async (code) => {
        if (code === 0 && fs.existsSync(muxedPath)) {
          // Replace the original video-only file with the muxed one
          try {
            await fs.promises.unlink(this.filePath);
          } catch {}
          this.filePath = muxedPath;
          const stats = fs.statSync(muxedPath);
          log(`[VideoRecording] Muxed file ready: ${muxedPath} (${stats.size} bytes)`);
        } else {
          log(`[VideoRecording] Mux failed (code=${code}): ${stderr.slice(-500)}`);
          // Keep the original video-only file for upload
        }
        resolve();
      });
      proc.on('error', (err) => {
        log(`[VideoRecording] Mux spawn error: ${err.message}`);
        resolve();
      });
    });
  }

  async cleanup(): Promise<void> {
    try {
      if (fs.existsSync(this.filePath)) {
        await fs.promises.unlink(this.filePath);
        log(`[VideoRecording] Cleaned up ${this.filePath}`);
      }
    } catch (err: any) {
      log(`[VideoRecording] Cleanup error: ${err.message}`);
    }
  }

  getFilePath(): string {
    return this.filePath;
  }

  getStartTime(): number {
    return this.startTime;
  }

  // ---------------------------------------------------------------------------

  private buildFfmpegArgs(): string[] {
    const fps = '10';
    const inputSize = '1920x1080';

    // Pre-input args (e.g. hwaccel flags that must appear before -i)
    let preInputArgs: string[] = [];
    let encoderArgs: string[];
    let outputFile: string;

    switch (this.hwaccel) {
      case 'vaapi': {
        // Intel iGPU / AMD Radeon via VA-API
        // Requires /dev/dri/renderD128 device in container
        encoderArgs = [
          '-vaapi_device', '/dev/dri/renderD128',
          '-vf', 'format=nv12,hwupload',
          '-c:v', 'h264_vaapi',
          '-qp', '28',
        ];
        outputFile = this.filePath; // .mp4
        break;
      }
      case 'nvenc': {
        // NVIDIA via NVENC — -hwaccel cuda must precede -i
        preInputArgs = ['-hwaccel', 'cuda'];
        encoderArgs = [
          '-c:v', 'h264_nvenc',
          '-cq', '28',
          '-preset', 'p2',
        ];
        outputFile = this.filePath; // .mp4
        break;
      }
      default: {
        if (this.encodeH264) {
          // CPU H.264 — universally supported including Safari
          encoderArgs = [
            '-c:v', 'libx264',
            '-crf', '28',
            '-preset', 'ultrafast',
            '-tune', 'zerolatency',
            '-pix_fmt', 'yuv420p',
          ];
        } else {
          // Software VP9 — excellent compression for screen content
          encoderArgs = [
            // neu-meet patch: crop off Chromium's tab/address/infobar rows (top 120 px) and the desktop
            // taskbar (bottom 24 px), so only the Meet page is recorded; then 1280 wide, which roughly
            // halves the encode cost and the file size. The 120 px include the ~40 px "unsupported command-line
            // flag: --disable-setuid-sandbox" infobar (the page starts at y=118: humanized input's calibrated offset
            // in every staging run). Chromium shows that bar for any such flag, and --no-sandbox is one too: the bar
            // stays while either flag is passed (join browser-args.ts, remote-browser args.ts). Only when both are
            // gone (or --test-type is added) and the bar is confirmed gone, re-measure the offset and lower this crop;
            // lowering it with the bar still up records the bar
            '-vf', 'crop=iw:ih-144:0:120,scale=1280:-2',
            '-c:v', 'libvpx-vp9',
            '-pix_fmt', 'yuv420p', // VP9 profile 0 — required for Safari compatibility
            '-crf', '35',
            '-b:v', '0',
            '-deadline', 'realtime',
            '-cpu-used', '8',
            '-row-mt', '1',
            // neu-meet patch: 2 threads (libvpx takes every core by default, 8 on the VM) and no lookahead, which
            // a realtime encode doesn't use: measured ~90 MB less RSS per bot, same file size, still ~18x realtime
            '-threads', '2',
            '-lag-in-frames', '0',
            // neu-meet patch: each cluster (about 5 s) is on disk as soon as it's encoded, for startParts; without
            // this ffmpeg holds up to 1 MiB back, minutes of a quiet call
            '-flush_packets', '1',
          ];
        }
        outputFile = this.filePath; // .webm or .mp4
        break;
      }
    }

    // Common input: x11grab from the virtual display
    const inputArgs = [
      '-f', 'x11grab',
      '-draw_mouse', '0',
      '-framerate', fps,
      '-video_size', inputSize,
      '-i', this.display,
    ];

    return [
      '-y',         // overwrite output file if exists
      ...preInputArgs,
      ...inputArgs,
      ...encoderArgs,
      '-an',        // no audio (audio is muxed in after recording stops)
      outputFile,
    ];
  }
}
