#!/usr/bin/env node
// Konfidencialumo (ISO/IEC 25010:2023 Security → Confidentiality) matavimas pagal ISO/IEC 25023
// metriką SCo-2-G „Data encryption correctness“: X = A / B × 100 %, kur
//   A – konfidencialių elementų, nerastų tinklo sraute atviru tekstu, skaičius;
//   B – visų perduotų konfidencialių elementų skaičius (3 × operacijų skaičius).
//
//   npm run confidentiality                 TC1 (K1, 100 operacijų) ir TC2 (K2, 100 operacijų)
//   npm run confidentiality -- K1           tik K1;   -- K2   tik K2
//   npm run confidentiality -- --ops 1000   kitas operacijų skaičius
//
// K1 – dabartinė sistema: klientas jungiasi tiesiai prie serverio per http:// ir ws://.
// K2 – tas pats serveris už „Caddy“ TLS atvirkštinio tarpinio serverio: https:// ir wss://.
// Viskas vyksta Docker tinkle: serveris, (K2) „Caddy“, srauto fiksavimas (tcpdump) ir srauto generatorius
// (traffic.cjs). Srautas fiksuojamas toje tinklo atkarpoje, kur jungiasi klientas, o tada „tshark“
// išrenka visų TCP srautų turinį ir jame ieškoma kiekvieno elemento reikšmės.
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DIR = __dirname;
const SERVER_DIR = path.resolve(DIR, '../../server');
const RESULTS_DIR = path.join(DIR, 'results');
const NETWORK = 'hungrybear-conf';
const NODE_IMAGE = 'node:22-alpine';
const CADDY_IMAGE = 'caddy:2-alpine';
const CAPTURE_IMAGE = 'hungrybear-capture';
const NAMES = { server: 'hungrybear-conf-server', caddy: 'hungrybear-conf-caddy', capture: 'hungrybear-conf-capture' };
const TYPES = ['password', 'token', 'message'];
const TYPE_LT = { password: 'slaptažodžiai', token: 'žetonai', message: 'žinutės' };

const CONFIGS = {
  K1: { title: 'K1 – http:// ir ws:// (dabartinė)', url: `http://${NAMES.server}:4000`, captureOn: NAMES.server, port: 4000 },
  K2: { title: 'K2 – https:// ir wss:// per „Caddy“ TLS', url: `https://${NAMES.caddy}`, captureOn: NAMES.caddy, port: 443 },
};

// ---------- argumentai ----------

const argv = process.argv.slice(2);
const opsIndex = argv.indexOf('--ops');
const OPS = opsIndex >= 0 ? Number(argv[opsIndex + 1]) : 100;
const selected = argv.filter((a, i) => CONFIGS[a] && argv[i - 1] !== '--ops');
const configs = selected.length ? selected : ['K1', 'K2'];

const die = (msg) => {
  console.error(`\nKLAIDA: ${msg}`);
  cleanup();
  process.exit(1);
};

// ---------- Docker ----------

const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 512 * 1024 * 1024 }).trim();
const remove = (name) => { try { docker('rm', '-f', name); } catch { /* nebuvo */ } };
const cleanup = () => Object.values(NAMES).forEach(remove);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const prepare = () => {
  try { docker('info', '--format', '{{.ServerVersion}}'); } catch { die('Docker nepasiekiamas. Paleiskite Docker Desktop.'); }
  try { docker('network', 'inspect', NETWORK); } catch { docker('network', 'create', NETWORK); }
  try {
    docker('image', 'inspect', CAPTURE_IMAGE);
  } catch {
    console.log('Kuriamas srauto fiksavimo atvaizdas (alpine + tcpdump + tshark)...');
    execFileSync('docker', ['build', '-t', CAPTURE_IMAGE, '-'], {
      input: 'FROM alpine:3.20\nRUN apk add --no-cache tcpdump tshark\n', stdio: ['pipe', 'inherit', 'inherit'],
    });
  }
};

const startContainers = (cfg) => {
  cleanup();
  docker('run', '-d', '--name', NAMES.server, '--network', NETWORK, '-e', 'DATA_DIR=/data',
    '-v', `${SERVER_DIR}:/app:ro`, '-w', '/app', NODE_IMAGE, 'node', 'index.js');
  if (cfg === 'K2') {
    docker('run', '-d', '--name', NAMES.caddy, '--network', NETWORK,
      '-v', `${path.join(DIR, 'Caddyfile')}:/etc/caddy/Caddyfile:ro`, CADDY_IMAGE);
  }
};

// tcpdump dalijasi tinklo vardų erdve su konteineriu, prie kurio jungiasi klientas
const startCapture = async (cfg, pcapName) => {
  const c = CONFIGS[cfg];
  docker('run', '-d', '--name', NAMES.capture, '--network', `container:${c.captureOn}`, '-v', `${RESULTS_DIR}:/cap`,
    CAPTURE_IMAGE, 'tcpdump', '-i', 'any', '-U', '-w', `/cap/${pcapName}`, `tcp port ${c.port}`);
  for (let i = 0; i < 40; i++) {
    if (/listening on/.test(spawnSync('docker', ['logs', NAMES.capture], { encoding: 'utf8' }).stderr ?? '')) return;
    await sleep(250);
  }
  die('tcpdump nepradėjo fiksuoti srauto.');
};

const generateTraffic = (cfg, runId, markersName) => {
  const res = spawnSync('docker', ['run', '--rm', '--network', NETWORK,
    '-v', `${DIR}:/work`, '-v', `${RESULTS_DIR}:/out`, '-v', `${path.join(SERVER_DIR, 'node_modules')}:/deps:ro`,
    '-e', 'NODE_PATH=/deps', '-e', 'NODE_TLS_REJECT_UNAUTHORIZED=0', '-e', 'NODE_NO_WARNINGS=1',
    NODE_IMAGE, 'node', '/work/traffic.cjs', CONFIGS[cfg].url, String(OPS), `/out/${markersName}`, runId], { stdio: 'inherit' });
  if (res.status !== 0) die('srauto generatorius baigėsi su klaida.');
};

// ---------- analizė ----------

const tshark = (pcapName, ...a) => docker('run', '--rm', '-v', `${RESULTS_DIR}:/cap`, CAPTURE_IMAGE, 'tshark', '-r', `/cap/${pcapName}`, ...a);

// Visų TCP srautų turinys (kiekviena kryptis atskirai, segmentai sujungti)
const capturedPayload = (pcapName) => {
  const out = tshark(pcapName, '-Y', 'tcp.len > 0', '-T', 'fields', '-e', 'tcp.stream', '-e', 'tcp.srcport', '-e', 'tcp.payload');
  const flows = new Map();
  let packets = 0;
  for (const line of out.split('\n')) {
    const [stream, port, hex] = line.trim().split('\t');
    if (!hex) continue;
    packets++;
    const key = `${stream}:${port}`;
    if (!flows.has(key)) flows.set(key, []);
    flows.get(key).push(Buffer.from(hex.replace(/:/g, ''), 'hex'));
  }
  const text = [...flows.values()].map((parts) => Buffer.concat(parts).toString('latin1')).join('\n');
  return { text, packets, flows: flows.size, bytes: text.length };
};

const tlsVersions = (pcapName) => {
  const out = tshark(pcapName, '-Y', 'tls.handshake.type == 2', '-T', 'fields',
    '-e', 'tls.handshake.version', '-e', 'tls.handshake.extensions.supported_version');
  const names = { '0x0304': 'TLS 1.3', '0x0303': 'TLS 1.2', '0x0302': 'TLS 1.1', '0x0301': 'TLS 1.0' };
  const found = new Set();
  for (const line of out.split('\n').filter(Boolean)) {
    const [legacy, supported] = line.trim().split('\t');
    const v = (supported || legacy || '').split(',')[0];
    found.add(names[v] ?? v);
  }
  return [...found];
};

const analyze = (pcapName, markers) => {
  const payload = capturedPayload(pcapName);
  const exposed = Object.fromEntries(TYPES.map((t) => [t, 0]));
  const total = Object.fromEntries(TYPES.map((t) => [t, 0]));
  for (const m of markers) {
    total[m.type]++;
    if (payload.text.includes(m.value)) exposed[m.type]++;
  }
  const B = markers.length;
  const A = B - Object.values(exposed).reduce((a, n) => a + n, 0);
  return { B, A, X: (A / B) * 100, exposed, total, tls: tlsVersions(pcapName), packets: payload.packets, flows: payload.flows };
};

// ---------- matavimas ----------

const measure = async (cfg, tc) => {
  const c = CONFIGS[cfg];
  const runId = `${cfg}${Date.now().toString(36)}`;
  const pcapName = `${tc}-${cfg}-${OPS}.pcap`;
  const markersName = `${tc}-${cfg}-${OPS}-elementai.json`;
  console.log(`\n=== ${tc}: ${c.title}, ${OPS} operacijų ===`);
  startContainers(cfg);
  await startCapture(cfg, pcapName);
  generateTraffic(cfg, runId, markersName);
  await sleep(1000);
  docker('stop', NAMES.capture);
  cleanup();

  const { markers, delivered } = JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, markersName), 'utf8'));
  const r = analyze(pcapName, markers);
  if (r.packets === 0) die('srauto fiksavimas tuščias – matavimas negalioja.');
  console.log(`  užfiksuota paketų su duomenimis: ${r.packets}, TCP srautų krypčių: ${r.flows}`);
  console.log(`  TLS versija: ${r.tls.length ? r.tls.join(', ') : 'nenaudojama'}`);
  for (const t of TYPES) console.log(`  rasta atviru tekstu – ${TYPE_LT[t].padEnd(14)} ${r.exposed[t]} / ${r.total[t]}`);
  console.log(`  X = A / B = ${r.A} / ${r.B} = ${r.X.toFixed(1)} %   (reikalavimas 100 % ir TLS ≥ 1.2)`);
  return { tc, config: cfg, title: c.title, ops: OPS, delivered, pcap: pcapName, ...r };
};

const passes = (r) => r.X === 100 && r.tls.some((v) => v === 'TLS 1.2' || v === 'TLS 1.3');

const main = async () => {
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  prepare();
  process.on('SIGINT', () => { cleanup(); process.exit(130); });

  const results = [];
  for (const [i, cfg] of configs.entries()) results.push(await measure(cfg, `TC${i + 1}`));

  const line = '-'.repeat(104);
  console.log(`\n${line}\nKONFIDENCIALUMO MATAVIMO REZULTATAI (ISO/IEC 25023 SCo-2-G, Data encryption correctness)\n${line}`);
  console.log('TC   Konfigūracija                            Oper.   B    Rasta atviru tekstu (sl./žet./žin.)   TLS       X        Atitiktis');
  for (const r of results) {
    const found = TYPES.map((t) => r.exposed[t]).join(' / ');
    console.log(`${r.tc.padEnd(4)} ${r.title.padEnd(40)} ${String(r.ops).padStart(5)} ${String(r.B).padStart(5)}    ${found.padEnd(36)} `
      + `${(r.tls[0] ?? '–').padEnd(9)} ${`${r.X.toFixed(1)} %`.padStart(7)}   ${passes(r) ? 'ATITINKA' : 'NEATITINKA'}`);
  }
  console.log(line);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.writeFileSync(path.join(RESULTS_DIR, `confidentiality-${stamp}.json`), JSON.stringify(results, null, 2));
  console.log(`Rezultatai ir .pcap failai (galima atidaryti Wireshark): ${RESULTS_DIR}`);
};

main().catch((e) => die(e.stack ?? String(e)));
