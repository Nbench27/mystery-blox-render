
import http from "node:http";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

const PORT = Number(process.env.PORT || 10000);
const TOKEN = process.env.RENDER_API_TOKEN || "";
const CLIP_COUNT = 8;
const TARGET_SECONDS = 61;
const WIDTH = 1080;
const HEIGHT = 1920;
const FPS = 30;
const FRAMES = TARGET_SECONDS * FPS;
const MAX_BODY = 1024 * 1024;

let busy = false;

function send(res, status, payload, headers = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": body.length,
    ...headers,
  });
  res.end(body);
}

function authorized(request) {
  const header = request.headers.authorization || "";
  if (!TOKEN || !header.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(TOKEN);
  if (given.length !== expected.length) return false;
  return crypto.timingSafeEqual(given, expected);
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("Corps de requête trop volumineux."));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new Error("Corps JSON invalide."));
      }
    });
    request.on("error", reject);
  });
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} a échoué (${code}) : ${stderr.slice(-800)}`));
    });
  });
}

async function download(url, destination) {
  const response = await fetch(url, { signal: AbortSignal.timeout(600000) });
  if (!response.ok) {
    throw new Error(`Téléchargement impossible (${response.status}) : ${url.slice(0, 80)}…`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length < 1024) {
    throw new Error("Fichier téléchargé vide ou tronqué.");
  }
  await fs.writeFile(destination, bytes);
  return bytes.length;
}

function buildFilter() {
  const parts = [];
  for (let i = 0; i < CLIP_COUNT; i += 1) {
    parts.push(
      `[${i}:v]scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease,` +
        `pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=black,` +
        `setsar=1,fps=${FPS},format=yuv420p[v${i}]`
    );
  }
  const labels = Array.from({ length: CLIP_COUNT }, (_, i) => `[v${i}]`).join("");
  parts.push(`${labels}concat=n=${CLIP_COUNT}:v=1:a=0[vall]`);
  parts.push(`[vall]trim=0:${TARGET_SECONDS},setpts=PTS-STARTPTS[vout]`);
  parts.push(
    `[${CLIP_COUNT}:a]aresample=48000,aformat=channel_layouts=stereo,` +
      `atrim=0:${TARGET_SECONDS},asetpts=PTS-STARTPTS,apad[aout]`
  );
  return parts.join(";");
}

async function encode(clipPaths, voiceoverPath, outputPath) {
  const args = ["-y", "-hide_banner", "-loglevel", "error"];
  for (const clip of clipPaths) args.push("-i", clip);
  args.push("-i", voiceoverPath);
  args.push(
    "-filter_complex",
    buildFilter(),
    "-map",
    "[vout]",
    "-map",
    "[aout]",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "23",
    "-profile:v",
    "high",
    "-pix_fmt",
    "yuv420p",
    "-r",
    String(FPS),
    "-frames:v",
    String(FRAMES),
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-movflags",
    "+faststart",
    "-t",
    String(TARGET_SECONDS),
    outputPath
  );
  await run("ffmpeg", args);
}

async function inspect(filePath) {
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    filePath,
  ]);
  const data = JSON.parse(stdout);
  const video = (data.streams || []).find((stream) => stream.codec_type === "video");
  const audio = (data.streams || []).find((stream) => stream.codec_type === "audio");
  return {
    duration: Number(data.format?.duration),
    video,
    audio,
  };
}

function validate(info) {
  if (!info.video) return "Aucun flux vidéo dans le fichier rendu.";
  const videoDuration = Number(info.video.duration ?? info.duration);
  if (!Number.isFinite(videoDuration) || Math.abs(videoDuration - TARGET_SECONDS) > 0.02) {
    return `Durée vidéo ${videoDuration} s au lieu de ${TARGET_SECONDS} s.`;
  }
  if (info.video.nb_frames && Number(info.video.nb_frames) !== FRAMES) {
    return `${info.video.nb_frames} images au lieu de ${FRAMES}.`;
  }
  if (info.video.codec_name !== "h264") return `Codec vidéo ${info.video.codec_name} au lieu de h264.`;
  if (info.video.width !== WIDTH || info.video.height !== HEIGHT) {
    return `Résolution ${info.video.width}×${info.video.height} au lieu de ${WIDTH}×${HEIGHT}.`;
  }
  if (info.video.pix_fmt !== "yuv420p") return `Format de pixel ${info.video.pix_fmt} au lieu de yuv420p.`;
  const [num, den] = String(info.video.avg_frame_rate || "0/1").split("/").map(Number);
  if (!num || Math.round(num / (den || 1)) !== FPS) {
    return `Cadence ${info.video.avg_frame_rate} au lieu de ${FPS}/1.`;
  }
  if (!info.audio) return "Aucune piste audio dans le fichier rendu.";
  if (info.audio.codec_name !== "aac") return `Codec audio ${info.audio.codec_name} au lieu de aac.`;
  return null;
}

async function render(payload) {
  const clips = Array.isArray(payload.clips) ? payload.clips : [];
  if (clips.length !== CLIP_COUNT) {
    throw new Error(`Le montage exige ${CLIP_COUNT} clips, reçu ${clips.length}.`);
  }
  const urls = clips.map((clip) => clip?.signed_url).filter((url) => typeof url === "string" && url);
  if (urls.length !== CLIP_COUNT) throw new Error("Chaque clip doit fournir une URL signée.");
  if (typeof payload.voiceover_url !== "string" || !payload.voiceover_url) {
    throw new Error("La voix off signée est obligatoire.");
  }

  const workdir = await fs.mkdtemp(path.join(os.tmpdir(), "blox-"));
  try {
    const clipPaths = [];
    for (let i = 0; i < CLIP_COUNT; i += 1) {
      const file = path.join(workdir, `clip-${i + 1}.mp4`);
      await download(urls[i], file);
      clipPaths.push(file);
    }
    const voicePath = path.join(workdir, "voice.mp3");
    await download(payload.voiceover_url, voicePath);

    const outputPath = path.join(workdir, "final.mp4");
    await encode(clipPaths, voicePath, outputPath);

    const info = await inspect(outputPath);
    const problem = validate(info);
    if (problem) throw new Error(`Contrôle serveur refusé : ${problem}`);

    const stats = await fs.stat(outputPath);
    return { path: outputPath, size: stats.size, duration: info.duration, workdir };
  } catch (error) {
    await fs.rm(workdir, { recursive: true, force: true });
    throw error;
  }
}

const server = http.createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/health") {
    return send(response, 200, { ok: true, busy });
  }
  if (request.method !== "POST" || !request.url?.startsWith("/jobs")) {
    return send(response, 404, { error: "Route inconnue." });
  }
  if (!authorized(request)) {
    return send(response, 401, { error: "Jeton invalide." });
  }
  if (busy) {
    return send(response, 429, { error: "Un montage est déjà en cours." });
  }

  busy = true;
  try {
    const payload = await readJson(request);
    const result = await render(payload);

    response.writeHead(200, {
      "Content-Type": "video/mp4",
      "Content-Length": result.size,
      "X-Video-Duration": String(result.duration),
    });
    const stream = createReadStream(result.path);
    stream.pipe(response);
    stream.on("close", () => {
      fs.rm(result.workdir, { recursive: true, force: true }).catch(() => {});
      busy = false;
    });
    stream.on("error", () => {
      response.destroy();
      fs.rm(result.workdir, { recursive: true, force: true }).catch(() => {});
      busy = false;
    });
  } catch (error) {
    busy = false;
    if (!response.headersSent) {
      send(response, 500, { error: error?.message || "Erreur de montage." });
    }
  }
});

server.listen(PORT, () => {
  console.log(`mystery-blox-render en écoute sur ${PORT}`);
});
