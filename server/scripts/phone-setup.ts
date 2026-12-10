// Usage: npm run phone-setup
// Prints the block of text the phone app imports (Settings → Quick setup → Paste setup), and writes it to
// phone-setup.txt so you can send the file to the phone instead. It contains your API token: delete the file
// once the phone is set up, and don't post the block anywhere public.
//
// Addresses are worked out automatically. Override them in .env if they come out wrong:
//   PUBLIC_URL=https://dell.your-tailnet.ts.net
//   LAN_URL=http://192.168.1.20:8787
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { tokenProblem } from '../src/app.ts';

const token = process.env.API_TOKEN ?? '';
const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? '127.0.0.1';

const problem = tokenProblem(token);
if (problem) {
  console.error(`${problem} Set API_TOKEN in server/.env first (see .env.example).`);
  process.exit(1);
}

/** The https://<machine>.<tailnet>.ts.net name, if Tailscale is installed and signed in. */
function tailscaleUrl(): string | null {
  const candidates = ['tailscale', 'C:\\Program Files\\Tailscale\\tailscale.exe', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];
  for (const exe of candidates) {
    if (exe.includes('\\') || exe.includes('/')) {
      if (!existsSync(exe)) continue;
    }
    try {
      const status = JSON.parse(execFileSync(exe, ['status', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
      const name = String(status?.Self?.DNSName ?? '').replace(/\.$/, '');
      if (name) return `https://${name}`;
    } catch {
      // Not on PATH / not running: try the next location.
    }
  }
  return null;
}

/** This machine's home-network address, skipping VPN and virtual-machine adapters. */
function lanUrl(): string | null {
  if (host === '127.0.0.1' || host === 'localhost') return null; // Server only listens locally.
  const skip = /virtual|vmware|vethernet|hyper-v|wsl|docker|loopback|tailscale|zerotier|vpn/i;
  const isPrivate = (ip: string) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
  const found: string[] = [];
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    if (skip.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal && isPrivate(a.address)) found.push(a.address);
    }
  }
  // Home routers almost always hand out 192.168.x.x; prefer that over 10.x / 172.x.
  found.sort((a, b) => Number(b.startsWith('192.168.')) - Number(a.startsWith('192.168.')));
  return found[0] ? `http://${found[0]}:${port}` : null;
}

const server = process.env.PUBLIC_URL || tailscaleUrl();
const home = process.env.LAN_URL || lanUrl();

if (!server && !home) {
  console.error('Could not work out an address for the phone. Set PUBLIC_URL and/or LAN_URL in server/.env.');
  process.exit(1);
}

const block = ['LifeLog setup', server && `server=${server}`, home && `home=${home}`, `token=${token}`]
  .filter(Boolean)
  .join('\n');

const file = resolve('phone-setup.txt');
writeFileSync(file, block + '\n');

console.log('\nCopy everything between the lines, then in the app: Settings → Paste setup\n');
console.log('─'.repeat(60));
console.log(block);
console.log('─'.repeat(60));
console.log(`\nAlso saved to ${file}`);
console.log('It contains your API token: delete it once your phone is set up.\n');
if (!server) console.log('Note: no Tailscale address found, so the phone will only upload at home.');
if (!home) {
  console.log(
    host === '127.0.0.1' || host === 'localhost'
      ? `Note: no home-network address (HOST in .env is ${host}, so the server only listens locally); the phone needs Tailscale.`
      : 'Note: no private network address found on this machine; the phone needs Tailscale. Set LAN_URL in .env if this is wrong.',
  );
}
