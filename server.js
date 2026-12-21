
const express = require("express");
const cors = require("cors");
const ffmpeg = require("ffmpeg-static");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { pipeline } = require("stream/promises");
const { Readable } = require("stream");

const app = express();

app.use(cors());
app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 10000;
const TOKEN = process.env.RENDER_API_TOKEN;

app.get("/health", (req, res) => {
  res.json({ ok: true, service: "Mystery Blox Render" });
});

async function downloadFile(url, destination) {
  if (!url || !url.startsWith("https://")) {
    throw new Error("Une URL HTTPS valide est obligatoire.");
  }

  const response = await fetch(url, {
    signal: AbortSignal.timeout(120000),
  });

  if (!response.ok || !response.body) {
    throw new Error("Téléchargement du média impossible.");
  }

  await pipeline(
    Readable.fromWeb(response.body),
    fs.createWriteStream(destination)
  );
}

function runFFmpeg(args) {
  return new Promise((resolve, reject) => {
    const process = spawn(ffmpeg, args);
    let errorOutput = "";

    process.stderr.on("data", (data) => {
      errorOutput += data.toString();
    });

    process.on("error", reject);

    process.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error("Erreur FFmpeg : " + errorOutput.slice(-1500)));
    });
  });
}

app.post("/jobs", async (req, res) => {
  if (!TOKEN || req.headers.authorization !== `Bearer ${TOKEN}`) {
    return res.status(401).json({ error: "Accès non autorisé." });
  }

  const { project_id, clips, voiceover_url } = req.body;

  if (
    !project_id ||
    !Array.isArray(clips) ||
    clips.length < 1 ||
    clips.length > 20 ||
    !voiceover_url
  ) {
    return res.status(400).json({
      error: "Projet, clips et voix off obligatoires.",
    });
  }

  const folder = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "mystery-blox-")
  );

  try {
    const clipPaths = [];

    for (let i = 0; i < clips.length; i++) {
      const file = path.join(folder, `clip-${i}.mp4`);
      await downloadFile(clips[i].signed_url, file);
      clipPaths.push(file);
    }

    const audioPath = path.join(folder, "voiceover.mp3");
    await downloadFile(voiceover_url, audioPath);

    const outputPath = path.join(folder, "final.mp4");

    const filters = clipPaths.map(
      (_, i) =>
        `[${i}:v]scale=1080:1920:force_original_aspect_ratio=increase,` +
        `crop=1080:1920,setsar=1,fps=30,format=yuv420p[v${i}]`
    );

    const inputs = clipPaths.map((_, i) => `[v${i}]`).join("");
    filters.push(
      `${inputs}concat=n=${clipPaths.length}:v=1:a=0[outv]`
    );

    const args = [];

    for (const clip of clipPaths) {
      args.push("-i", clip);
    }

    args.push("-i", audioPath);

    args.push(
      "-filter_complex", filters.join(";"),
      "-map", "[outv]",
      "-map", `${clipPaths.length}:a`,
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-crf", "23",
      "-c:a", "aac",
      "-b:a", "192k",
      "-shortest",
      "-movflags", "+faststart",
      "-y", outputPath
    );

    await runFFmpeg(args);

    res.setHeader("Content-Type", "video/mp4");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="mystery-blox.mp4"'
    );

    res.send(await fs.promises.readFile(outputPath));
  } catch (error) {
    console.error(error);
    if (!res.headersSent) {
      res.status(500).json({ error: "Le rendu vidéo a échoué." });
    }
  } finally {
    await fs.promises.rm(folder, { recursive: true, force: true });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Mystery Blox Render lancé sur le port ${PORT}`);
});
