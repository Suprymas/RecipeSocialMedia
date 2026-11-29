#!/usr/bin/env node
// Išplėtojamumo (Scalability) matavimo paleidimas.
//
//   npm run scalability -- A            konfigūracija A (2 vCPU, 4 GB RAM)
//   npm run scalability -- B            konfigūracija B (4 vCPU, 8 GB RAM)
//   npm run scalability:report          palygina paskutinius A ir B rezultatus, apskaičiuoja K = VU_B / VU_A
//   npm run scalability -- server A     tik paleidžia serverio konteinerį (kai k6 leidžiamas iš kito kompiuterio)
//
// Kiekvienai konfigūracijai: paleidžiamas serveris Docker konteineryje su --cpus/--memory ribomis ir tuščia DB,
// sukuriami testiniai naudotojai, receptai, istorijos ir grupės po 10 narių, tada k6 vykdo pakopas
// 50 → 100 → 200 → 400 VU (kiekviena 30 s pasiekimas + 3 min laikymas). Įveikus 400 VU, apkrova didinama
// po --increment, kol pakopa neįveikiama (arba pasiekiamas --max-vus). Rezultatas – didžiausias VU skaičius,
// kai ši ir visos mažesnės pakopos įveiktos.
//
// Parinktys:
//   --steps 50,100,200,400   pradinės pakopos            --increment 200   žingsnis po paskutinės pakopos
//   --max-vus 2000           viršutinė riba               --hold 3m --ramp 30s --think 5
//   --target http://IP:PORT  naudoti jau veikiantį serverį (be Docker), pvz., kitame kompiuteryje
//   --k6 local|docker        k6 iš PATH (numatyta, jei įdiegtas) arba grafana/k6 Docker atvaizdas
//   --keep                   nepašalinti serverio konteinerio po matavimo
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DIR = __dirname;
const SERVER_DIR = path.resolve(DIR, '../../server');
const DATA_DIR = path.join(DIR, 'data');
const RESULTS_DIR = path.join(DIR, 'results');
const NODE_IMAGE = 'node:22-alpine';
const K6_IMAGE = 'grafana/k6';
// k6 ir serverio konteineriai jungiasi tiesiogiai per šį tinklą: Docker Desktop prievadų persiuntimas
// (host.docker.internal) dalies WebSocket ryšių neatidaro, ir matavimas būtų iškreiptas.
const NETWORK = 'hungrybear-load';
// winget/MSI diegimo vieta, kai k6 dar nėra PATH (pvz., terminalas atidarytas prieš diegimą)
const K6_DEFAULT_PATHS = [path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'k6', 'k6.exe')];
const PASSWORD = 'loadtest123';
const GROUP_SIZE = 10;

const CONFIGS = {
  A: { cpus: 2, memory: '4g', port: 4101 },
  B: { cpus: 4, memory: '8g', port: 4102 },
};

// ---------- argumentai ----------

const parseArgs = (argv) => {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) opts._.push(a);
    else if (a === '--keep') opts.keep = true;
    else opts[a.slice(2)] = argv[++i];
  }
  return opts;
};

const args = parseArgs(process.argv.slice(2));
const settings = {
  steps: String(args.steps ?? '50,100,200,400').split(',').map(Number),
  increment: Number(args.increment ?? 200),
  maxVus: Number(args['max-vus'] ?? 2000),
  hold: args.hold ?? '3m',
  ramp: args.ramp ?? '30s',
  think: args.think ?? '5',
  target: args.target?.replace(/\/$/, ''),
  keep: !!args.keep,
};

const die = (msg) => {
  console.error(`\nKLAIDA: ${msg}`);
  process.exit(1);
};

// ---------- Docker ----------

const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const containerName = (cfg) => `hungrybear-load-${cfg}`;

const checkDocker = (cfg) => {
  let info;
  try {
    info = JSON.parse(docker('info', '--format', '{{json .}}'));
  } catch {
    die('Docker nepasiekiamas. Paleiskite Docker Desktop ir bandykite dar kartą.');
  }
  const need = CONFIGS[cfg];
  const memGb = info.MemTotal / 1024 ** 3;
  if (info.NCPU < need.cpus || memGb < Number.parseFloat(need.memory)) {
    die(`Docker turi ${info.NCPU} CPU ir ${memGb.toFixed(1)} GB RAM, o konfigūracijai ${cfg} reikia ${need.cpus} CPU ir ${need.memory}. `
      + 'Padidinkite resursus Docker Desktop → Settings → Resources (arba WSL2 .wslconfig).');
  }
};

const stopServer = (cfg) => {
  try { docker('rm', '-f', containerName(cfg)); } catch { /* nebuvo */ }
};

const startServer = async (cfg) => {
  const c = CONFIGS[cfg];
  checkDocker(cfg);
  stopServer(cfg);
  try { docker('network', 'inspect', NETWORK); } catch { docker('network', 'create', NETWORK); }
  console.log(`Paleidžiamas serveris: konfigūracija ${cfg} (${c.cpus} vCPU, ${c.memory} RAM), http://localhost:${c.port}`);
  docker('run', '-d', '--name', containerName(cfg), '--network', NETWORK,
    `--cpus=${c.cpus}`, `--memory=${c.memory}`, `--memory-swap=${c.memory}`,
    '-p', `${c.port}:4000`, '-e', 'DATA_DIR=/data',
    '-v', `${SERVER_DIR}:/app:ro`, '-w', '/app', NODE_IMAGE, 'node', 'index.js');
  const base = `http://localhost:${c.port}`;
  await waitForHealth(base);
  return base;
};

const sampleStats = (cfg) => {
  try {
    const [cpu, mem] = docker('stats', '--no-stream', '--format', '{{.CPUPerc}}|{{.MemUsage}}', containerName(cfg)).split('|');
    return { cpu: Number.parseFloat(cpu), mem: mem.split('/')[0].trim() };
  } catch {
    return null;
  }
};

// ---------- HTTP ----------

const waitForHealth = async (base) => {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch { /* dar nepasileido */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  die(`Serveris ${base} neatsako į /health.`);
};

const api = async (base, urlPath, body, token) => {
  const res = await fetch(`${base}${urlPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${urlPath}: HTTP ${res.status} ${JSON.stringify(json.error ?? json)}`);
  return json;
};

const insert = (base, token, table, payload, extra = {}) =>
  api(base, '/query', { table, action: 'insert', filters: [], orders: [], payload, ...extra }, token);

// ---------- testiniai duomenys ----------
// Kiekvienas naudotojas turi 2 receptus, kas penktas – istoriją; kas 10 naudotojų sudaro grupę.

const seedUsers = async (base, state, count) => {
  const target = Math.ceil(count / GROUP_SIZE) * GROUP_SIZE;
  if (state.users.length >= target) return;
  console.log(`Kuriami testiniai naudotojai: ${state.users.length} → ${target}`);
  while (state.users.length < target) {
    const i = state.users.length;
    const email = `load-${state.runId}-${i}@load.test`;
    const { user, session } = await api(base, '/auth/signup', { email, password: PASSWORD, options: { data: { username: `load_${i}` } } });
    const u = { email, password: PASSWORD, id: user.id, token: session.access_token, groupId: null };
    await insert(base, u.token, 'recipes', [1, 2].map((n) => ({
      user_id: u.id, title: `Testinis receptas ${i}-${n}`, story: 'Testiniai duomenys.', tags: ['seed'],
    })));
    if (i % 5 === 0) await insert(base, u.token, 'stories', { user_id: u.id, title: `Istorija ${i}` });
    state.users.push(u);

    if (state.users.length % GROUP_SIZE === 0) {
      const members = state.users.slice(-GROUP_SIZE);
      const owner = members[0];
      const group = await insert(base, owner.token, 'groups', { name: `Apkrovos grupė ${i}`, created_by: owner.id },
        { returning: true, single: 'single', columns: '*' });
      await insert(base, owner.token, 'group_members', members.map((m, k) =>
        ({ group_id: group.data.id, user_id: m.id, role: k === 0 ? 'owner' : 'member' })));
      members.forEach((m) => { m.groupId = group.data.id; });
    }
    if (state.users.length % 100 === 0) console.log(`  sukurta ${state.users.length}`);
  }
  fs.writeFileSync(state.usersFile, JSON.stringify(state.users.map(({ email, password, groupId }) => ({ email, password, groupId }))));
};

// ---------- k6 ----------

// Grąžina k6 komandą (iš PATH arba numatytos diegimo vietos) arba null
const findLocalK6 = () => {
  for (const candidate of ['k6', ...K6_DEFAULT_PATHS]) {
    try {
      execFileSync(candidate, ['version'], { stdio: 'ignore' });
      return candidate;
    } catch { /* nėra */ }
  }
  return null;
};

const runK6 = (state, vus) => new Promise((resolve) => {
  const summaryRel = 'results/.step-summary.json';
  const usersRel = `./data/${path.basename(state.usersFile)}`;
  const env = {
    BASE_URL: state.k6BaseUrl, VUS: String(vus), HOLD: settings.hold, RAMP: settings.ramp,
    THINK_S: settings.think, USERS_FILE: usersRel, SUMMARY_FILE: summaryRel,
  };
  const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  const network = state.cfg ? ['--network', NETWORK] : [];
  const [cmd, cmdArgs] = state.k6 === 'docker'
    ? ['docker', ['run', '--rm', ...network, '-v', `${DIR}:/scripts`, '-w', '/scripts', K6_IMAGE, 'run', '--quiet', ...envArgs, 'load-test.js']]
    : [state.k6Command, ['run', '--quiet', ...envArgs, 'load-test.js']];

  const summaryFile = path.join(DIR, summaryRel);
  fs.rmSync(summaryFile, { force: true });
  const stats = [];
  const timer = state.cfg ? setInterval(() => { const s = sampleStats(state.cfg); if (s) stats.push(s); }, 10_000) : null;
  const child = spawn(cmd, cmdArgs, { cwd: DIR, stdio: 'inherit' });
  child.on('close', (code) => {
    if (timer) clearInterval(timer);
    // k6 grąžina 99, kai neįvykdyti thresholds – tai normalus neįveiktos pakopos rezultatas
    if (!fs.existsSync(summaryFile)) die(`k6 baigėsi su kodu ${code} ir nesukūrė rezultatų failo.`);
    const result = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
    if (stats.length) {
      result.serverCpuMaxPercent = Math.max(...stats.map((s) => s.cpu));
      result.serverCpuAvgPercent = stats.reduce((a, s) => a + s.cpu, 0) / stats.length;
      result.serverMemLast = stats.at(-1).mem;
    }
    resolve(result);
  });
});

// ---------- rezultatai ----------

const fmt = (v, digits = 0) => (v == null ? '–' : v.toFixed(digits));
const pct = (v) => (v == null ? '–' : `${(v * 100).toFixed(2)}`);

const printTable = (title, steps) => {
  console.log(`\n${title}`);
  console.log('VU    login  recipes  stories  send_msg  publish   klaidos %  WS≤1s %   CPU max %  rezultatas');
  console.log('      p95 ms  p95 ms   p95 ms   p95 ms    p95 ms');
  for (const s of steps) {
    const p = s.p95;
    console.log(`${String(s.vus).padEnd(5)} ${fmt(p.login).padStart(6)} ${fmt(p.recipes).padStart(8)} ${fmt(p.stories).padStart(8)} `
      + `${fmt(p.send_message).padStart(9)} ${fmt(p.publish_recipe).padStart(9)} ${pct(s.failedRate).padStart(10)} `
      + `${pct(s.wsDeliveredRate).padStart(8)} ${fmt(s.serverCpuMaxPercent).padStart(11)}  ${s.passed ? 'ĮVEIKTA' : 'NEĮVEIKTA'}`);
  }
};

const maxPassed = (steps) => {
  let best = 0;
  for (const s of steps) {
    if (!s.passed) break;
    best = s.vus;
  }
  return best;
};

const stepPlan = function* () {
  let last = 0;
  for (const v of settings.steps) {
    last = v;
    yield v;
  }
  for (let v = last + settings.increment; v <= settings.maxVus; v += settings.increment) yield v;
};

// ---------- komandos ----------

const runConfig = async (cfg) => {
  if (!CONFIGS[cfg]) die('Nurodykite konfigūraciją: A arba B.');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(RESULTS_DIR, { recursive: true });

  const k6Command = findLocalK6();
  const k6 = args.k6 ?? (k6Command ? 'local' : 'docker');
  if (k6 === 'local' && !k6Command) die('k6 nerastas. Įdiekite: winget install GrafanaLabs.k6 (arba naudokite --k6 docker).');
  const base = settings.target ?? await startServer(cfg);
  // k6 Docker konteineryje serverį pasiekia tiesiogiai per Docker tinklą (be prievadų persiuntimo)
  let k6BaseUrl = base;
  if (k6 === 'docker') {
    k6BaseUrl = settings.target
      ? base.replace(/\/\/(localhost|127\.0\.0\.1)/, '//host.docker.internal')
      : `http://${containerName(cfg)}:4000`;
  }
  const state = {
    cfg: settings.target ? null : cfg,
    runId: Date.now().toString(36),
    users: [],
    usersFile: path.join(DATA_DIR, `users-${cfg}.json`),
    k6,
    k6Command,
    k6BaseUrl,
  };
  const cleanup = () => { if (!settings.target && !settings.keep) stopServer(cfg); };
  process.on('SIGINT', () => { cleanup(); process.exit(130); });

  console.log(`k6: ${k6 === 'docker' ? `Docker (${K6_IMAGE})` : 'vietinis'}, serveris: ${base}`);
  const steps = [];
  for (const vus of stepPlan()) {
    await seedUsers(base, state, vus);
    console.log(`\n=== Konfigūracija ${cfg}: pakopa ${vus} VU ===`);
    const result = await runK6(state, vus);
    steps.push(result);
    if (!result.passed) break;
  }
  cleanup();

  const c = CONFIGS[cfg];
  const out = {
    config: cfg, cpus: c.cpus, memory: c.memory, target: settings.target ?? `docker ${NODE_IMAGE}`,
    finishedAt: new Date().toISOString(), settings, maxPassedVus: maxPassed(steps), steps,
  };
  const stamp = out.finishedAt.replace(/[:.]/g, '-');
  fs.writeFileSync(path.join(RESULTS_DIR, `scalability-${cfg}-${stamp}.json`), JSON.stringify(out, null, 2));
  fs.writeFileSync(path.join(RESULTS_DIR, `latest-${cfg}.json`), JSON.stringify(out, null, 2));

  printTable(`KONFIGŪRACIJA ${cfg} (${c.cpus} vCPU, ${c.memory} RAM)`, steps);
  console.log(`\nVU_${cfg} = ${out.maxPassedVus} (didžiausia įveikta pakopa, kai visos mažesnės taip pat įveiktos)`);
  console.log(`Rezultatai: ${path.join(RESULTS_DIR, `latest-${cfg}.json`)}`);
};

const report = () => {
  const load = (cfg) => {
    const file = path.join(RESULTS_DIR, `latest-${cfg}.json`);
    if (!fs.existsSync(file)) die(`Nėra konfigūracijos ${cfg} rezultatų. Paleiskite: npm run scalability -- ${cfg}`);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  };
  const a = load('A');
  const b = load('B');
  printTable(`KONFIGŪRACIJA A (${a.cpus} vCPU, ${a.memory} RAM), ${a.finishedAt}`, a.steps);
  printTable(`KONFIGŪRACIJA B (${b.cpus} vCPU, ${b.memory} RAM), ${b.finishedAt}`, b.steps);
  const k = a.maxPassedVus ? b.maxPassedVus / a.maxPassedVus : null;
  console.log('\nIŠPLĖTOJAMUMO REZULTATAS');
  console.log(`VU_A = ${a.maxPassedVus}, VU_B = ${b.maxPassedVus}`);
  console.log(`K = VU_B / VU_A = ${k == null ? '– (A neįveikė nė vienos pakopos)' : k.toFixed(2)}   (reikalavimas K ≥ 1,5)   ${k != null && k >= 1.5 ? 'ATITINKA' : 'NEATITINKA'}`);
  console.log(`VU_B = ${b.maxPassedVus}   (reikalavimas VU_B ≥ 400)   ${b.maxPassedVus >= 400 ? 'ATITINKA' : 'NEATITINKA'}`);
  console.log(`Bendras įvertinimas: ${k != null && k >= 1.5 && b.maxPassedVus >= 400 ? 'ATITINKA' : 'NEATITINKA'}`);
};

const main = async () => {
  const [cmd, cfg] = args._;
  if (cmd === 'report') return report();
  if (cmd === 'server') {
    if (!CONFIGS[cfg]) die('Nurodykite konfigūraciją: server A arba server B.');
    const base = await startServer(cfg);
    console.log(`Serveris veikia: ${base}. Sustabdyti: docker rm -f ${containerName(cfg)}`);
    return;
  }
  return runConfig(cmd);
};

main().catch((e) => die(e.stack ?? String(e)));
