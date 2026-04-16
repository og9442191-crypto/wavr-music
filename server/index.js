const express = require('express');
const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;
const YTDLP = path.join(__dirname, 'yt-dlp');

function ensureYtDlp() {
  if (fs.existsSync(YTDLP)) {
    try {
      execSync(`${YTDLP} --version`, { timeout: 10000 });
      console.log('yt-dlp ok!');
    } catch (e) {
      console.error('yt-dlp found but failed verification:', e.message);
    }
    return;
  }
  console.log('Baixando yt-dlp...');
  try {
    execSync(
      `curl -sL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o ${YTDLP} && chmod +x ${YTDLP}`,
      { timeout: 60000 }
    );
    console.log('yt-dlp instalado!');
  } catch (e) {
    console.error('Failed to download yt-dlp:', e.message);
  }
}

/**
 * Classify a yt-dlp failure into an appropriate HTTP status and user-facing message
 * based on the stderr output and exit code.
 */
function classifyYtDlpError(stderr, exitCode) {
  const err = stderr.toLowerCase();

  if (err.includes('http error 429') || err.includes('too many requests')) {
    return {
      status: 429,
      error: 'Rate limited by YouTube — please wait a moment and try again',
      code: 'RATE_LIMITED'
    };
  }

  if (err.includes('video unavailable') || err.includes('this video is not available')) {
    return {
      status: 404,
      error: 'This video is unavailable or has been removed',
      code: 'VIDEO_UNAVAILABLE'
    };
  }

  if (err.includes('private video') || err.includes('sign in to confirm your age') || err.includes('login required')) {
    return {
      status: 403,
      error: 'This video is private or age-restricted and cannot be streamed',
      code: 'VIDEO_RESTRICTED'
    };
  }

  if (err.includes('copyright') || err.includes('blocked')) {
    return {
      status: 403,
      error: 'This video is blocked due to copyright restrictions',
      code: 'VIDEO_BLOCKED'
    };
  }

  if (err.includes('is not a valid url') || err.includes('unsupported url') || err.includes('no video formats found')) {
    return {
      status: 404,
      error: 'No streamable audio found for this video',
      code: 'NO_STREAM_FOUND'
    };
  }

  if (err.includes('unable to download') || err.includes('urlopen error') || err.includes('connection') || err.includes('network')) {
    return {
      status: 502,
      error: 'Network error while fetching stream — YouTube may be unreachable',
      code: 'NETWORK_ERROR'
    };
  }

  return {
    status: 500,
    error: 'Unexpected error while fetching stream',
    code: 'INTERNAL_ERROR'
  };
}

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/api/health', (req, res) => {
  const exists = fs.existsSync(YTDLP);
  let executable = false;
  if (exists) {
    try {
      fs.accessSync(YTDLP, fs.constants.X_OK);
      executable = true;
    } catch (_) {}
  }
  res.json({ ok: exists && executable, ytdlp: exists, executable });
});

app.get('/api/stream', (req, res) => {
  const { id } = req.query;

  if (!id) {
    return res.status(400).json({
      error: 'Missing required query parameter: id',
      code: 'MISSING_ID'
    });
  }

  if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) {
    return res.status(400).json({
      error: 'Invalid video ID format — must be exactly 11 alphanumeric characters',
      code: 'INVALID_ID'
    });
  }

  if (!fs.existsSync(YTDLP)) {
    return res.status(503).json({
      error: 'yt-dlp binary not found — the server is not ready to stream',
      code: 'YTDLP_NOT_FOUND'
    });
  }

  try {
    fs.accessSync(YTDLP, fs.constants.X_OK);
  } catch (_) {
    return res.status(503).json({
      error: 'yt-dlp binary is not executable — the server needs to be reconfigured',
      code: 'YTDLP_NOT_EXECUTABLE'
    });
  }

  console.log('>>> Buscando:', id);

  // User-agent de browser real + extractor-args para usar JS nativo do Node
  const args = [
    '--no-check-certificates',
    '--no-playlist',
    '--socket-timeout', '15',
    '--retries', '5',
    // Simula browser real para evitar bloqueio 429
    '--user-agent', 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Mobile Safari/537.36',
    '--add-header', 'Accept-Language:pt-BR,pt;q=0.9,en;q=0.8',
    '--add-header', 'Accept:text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    // Usa o extrator javascript nativo do Node.js
    '--extractor-args', 'youtube:player_client=android',
    '-f', 'bestaudio',
    '--get-url',
    `https://www.youtube.com/watch?v=${id}`
  ];

  let done = false;
  const child = spawn(YTDLP, args);
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; process.stdout.write('[yt-dlp] ' + d); });

  child.on('error', spawnErr => {
    clearTimeout(timer);
    if (done) return;
    done = true;
    console.error('<<< SPAWN ERROR:', spawnErr.message);
    res.status(500).json({
      error: 'Failed to start yt-dlp process: ' + spawnErr.message,
      code: 'SPAWN_ERROR'
    });
  });

  const timer = setTimeout(() => {
    if (done) return; done = true;
    child.kill();
    console.error('<<< TIMEOUT:', id);
    res.status(504).json({
      error: 'Request timed out — yt-dlp took too long to respond. Please try again',
      code: 'TIMEOUT'
    });
  }, 40000);

  child.on('close', code => {
    clearTimeout(timer);
    if (done) return; done = true;
    const url = out.trim().split('\n')[0];
    if (code === 0 && url && url.startsWith('http')) {
      console.log('<<< OK:', id);
      return res.json({ url });
    }

    const classified = classifyYtDlpError(err, code);
    console.error(`<<< FAIL (exit=${code}, type=${classified.code}):`, err.slice(0, 300));
    res.status(classified.status).json({
      error: classified.error,
      code: classified.code,
      detail: err.slice(0, 300)
    });
  });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`WAVR na porta ${PORT}`);
  ensureYtDlp();
});
