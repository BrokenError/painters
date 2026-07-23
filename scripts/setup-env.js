#!/usr/bin/env node
import { writeFileSync, readFileSync, existsSync } from 'fs';
import { execSync } from 'child_process';
import { networkInterfaces } from 'os';

const ENV_FILE = process.env.ENV_FILE || '.env';
const PORT = process.env.PORT || '3000';
const ROOM_PASSWORD = process.env.ROOM_PASSWORD || 'painters';

function detectHostIp() {
  if (process.platform === 'darwin') {
    for (const iface of ['en0', 'en1', 'en2', 'en3']) {
      try {
        const out = execSync(`ipconfig getifaddr ${iface}`, {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'ignore'],
        }).trim();
        if (out && !out.startsWith('127.')) return out;
      } catch { /* try next */ }
    }
  }

  try {
    const out = execSync('ip route get 1.1.1.1', {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      shell: true,
    });
    const match = out.match(/\bsrc\s+(\S+)/);
    if (match && !match[1].startsWith('127.')) return match[1];
  } catch { /* fall through */ }

  const nets = networkInterfaces();
  for (const name of Object.keys(nets)) {
    if (/^(lo|docker|veth|utun|br-)/.test(name)) continue;
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal && !net.address.startsWith('127.')) {
        return net.address;
      }
    }
  }

  return '127.0.0.1';
}

function generateSecret() {
  try {
    return execSync('openssl rand -hex 32', { encoding: 'utf8' }).trim();
  } catch {
    return crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
  }
}

function parseEnvValue(line) {
  const idx = line.indexOf('=');
  if (idx === -1) return null;
  return line.slice(idx + 1).trim();
}

function readExistingJwt() {
  if (!existsSync(ENV_FILE)) return generateSecret();
  for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
    if (line.startsWith('JWT_SECRET=')) {
      const val = parseEnvValue(line);
      if (val) return val;
    }
  }
  return generateSecret();
}

function main() {
  const hostIp = detectHostIp();
  const jwtSecret = readExistingJwt();

  writeFileSync(ENV_FILE, `# Auto-generated — ${new Date().toISOString()}
HOST_IP=${hostIp}
PORT=${PORT}
ROOM_PASSWORD=${ROOM_PASSWORD}
JWT_SECRET=${jwtSecret}
`);

  console.log('');
  console.log('  Painters is ready!');
  console.log('  ─────────────────────────────────');
  console.log(`  Join URL: http://${hostIp}:${PORT}`);
  console.log(`  Password: ${ROOM_PASSWORD}`);
  console.log('');
  console.log('  Run: docker compose up --build');
  console.log('  Or:  npm run dev');
  console.log('');
}

main();
