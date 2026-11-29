// k6 apkrovos scenarijus išplėtojamumui (ISO/IEC 25010:2023 Flexibility → Scalability) matuoti.
//
// Viena pakopa = VUS virtualių naudotojų (VU): RAMP per tiek laiko pasiekiamas VUS, tada HOLD laikoma.
// Kiekvienas VU atkartoja programėlės veiksmus (tos pačios užklausos kaip services/Backend.js ir ekranai):
//   1. prisijungia (POST /auth/login, vieną kartą per VU);
//   2. užkrauna receptus (GET /auth/user, recipes, po profilio užklausą kiekvienam receptui – kaip HomeScreen);
//   3. užkrauna istorijas (GET /auth/user, 10 naujausių istorijų, po profilio užklausą kiekvienai);
//   4. prisijungia prie grupės pokalbio per WebSocket /realtime ir siunčia žinutę (broadcast + įrašas į messages);
//   5. kas dešimtas VU publikuoja receptą (recipes + recipe_ingredients + recipe_steps).
// Po kiekvieno ciklo VU laukia THINK_S sekundžių, todėl veiksmų dažnis abiem konfigūracijoms vienodas.
//
// WebSocket žinutės pristatymas: VU atidaro du ryšius į tą patį grupės kanalą – „siuntėją“ ir „gavėją“
// (kito grupės nario įrenginys). Kai abu prisijungę prie kanalo, siuntėjas išsiunčia žinutę ir matuojama,
// per kiek laiko ją gauna gavėjas. Negauta per WS_TIMEOUT_MS žinutė laikoma nepristatyta.
//
// Paleidžiama per metrics/scalability/run.cjs (žr. metrics/README.md), bet galima ir tiesiogiai:
//   k6 run -e BASE_URL=http://localhost:4101 -e VUS=50 -e USERS_FILE=./data/users-A.json load-test.js
import http from 'k6/http';
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import { Counter, Rate, Trend } from 'k6/metrics';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'k6/timers';
import { WebSocket } from 'k6/websockets';

const BASE_URL = (__ENV.BASE_URL || 'http://localhost:4101').replace(/\/$/, '');
const WS_URL = `${BASE_URL.replace(/^http/, 'ws')}/realtime`;
const USERS = JSON.parse(open(__ENV.USERS_FILE || './data/users.json'));
const VUS = Number(__ENV.VUS || 50);
const RAMP = __ENV.RAMP || '30s';
const HOLD = __ENV.HOLD || '3m';
const THINK_S = Number(__ENV.THINK_S || 5);
const SUMMARY_FILE = __ENV.SUMMARY_FILE || '';

// Priėmimo kriterijai iš KD1 2 lentelės
const P95_LIMIT_MS = 1000;
const MAX_FAILED_RATE = 0.01;
const MIN_WS_DELIVERED_RATE = 0.99;
const WS_TIMEOUT_MS = 5000;
const READY_RETRY_MS = 200;

const OPS = ['login', 'recipes', 'stories', 'send_message', 'publish_recipe'];
const MESSAGE_TEXT = 'Apkrovos testo žinutė';

export const options = {
  scenarios: {
    load: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [{ duration: RAMP, target: VUS }, { duration: HOLD, target: VUS }],
      gracefulStop: '30s',
    },
  },
  thresholds: {
    ...Object.fromEntries(OPS.map((op) => [`http_req_duration{op:${op}}`, [`p(95)<=${P95_LIMIT_MS}`]])),
    op_failed: [`rate<=${MAX_FAILED_RATE}`],
    ws_delivered_1s: [`rate>=${MIN_WS_DELIVERED_RATE}`],
  },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'max'],
};

const opFailed = new Rate('op_failed');
const wsDelivered = new Rate('ws_delivered_1s');
const wsDeliveryMs = new Trend('ws_delivery_ms', true);
// Kodėl žinutė nepristatyta (diagnostikai)
const WS_FAIL_REASONS = ['timeout_open', 'timeout_ready', 'timeout_delivery', 'closed', 'error', 'late'];
const wsFail = Object.fromEntries(WS_FAIL_REASONS.map((r) => [r, new Counter(`ws_fail_${r}`)]));

// ---------- HTTP ----------

const params = (op, token) => ({
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  tags: { op },
  timeout: '10s',
});

const json = (res, selector) => {
  try { return res.json(selector); } catch { return undefined; }
};

// Operacija sėkminga, jei HTTP 200 ir atsakymo turinys teisingas
const verify = (op, res, isValid) => {
  const success = check(res, { [`${op}: HTTP 200 ir teisingas turinys`]: (r) => r.status === 200 && isValid(r) });
  opFailed.add(!success, { op });
  return success;
};

// Užklausa POST /query taip, kaip ją suformuoja services/Backend.js QueryBuilder
const queryRequest = (op, token, q) => ({
  method: 'POST',
  url: `${BASE_URL}/query`,
  body: JSON.stringify({ action: 'select', columns: '*', filters: [], orders: [], ...q }),
  params: params(op, token),
});
const query = (op, token, q) => {
  const r = queryRequest(op, token, q);
  return http.post(r.url, r.body, r.params);
};
const eq = (column, value) => ({ column, op: 'eq', value });

const login = (user) => {
  const res = http.post(`${BASE_URL}/auth/login`, JSON.stringify({ email: user.email, password: user.password }), params('login'));
  if (!verify('login', res, (r) => typeof json(r, 'session.access_token') === 'string')) return null;
  return { token: json(res, 'session.access_token'), userId: json(res, 'user.id') };
};

const getUser = (op, s) => {
  const res = http.get(`${BASE_URL}/auth/user`, params(op, s.token));
  return verify(op, res, (r) => json(r, 'user.id') === s.userId);
};

// HomeScreen.loadRecipes: savo receptai, tada lygiagrečiai kiekvieno autoriaus vardas
const loadRecipes = (s) => {
  if (!getUser('recipes', s)) return;
  const res = query('recipes', s.token, { table: 'recipes', filters: [eq('user_id', s.userId)] });
  if (!verify('recipes', res, (r) => Array.isArray(json(r, 'data')))) return;
  const lookups = json(res, 'data').map((recipe) =>
    queryRequest('recipes', s.token, { table: 'profiles', columns: 'username', filters: [eq('id', recipe.user_id)], limit: 1 }));
  for (const r of http.batch(lookups)) verify('recipes', r, (x) => json(x, 'data.0.username') != null);
};

// HomeScreen.loadStories: 10 naujausių istorijų, tada paeiliui kiekvienos autoriaus profilis
const loadStories = (s) => {
  if (!getUser('stories', s)) return;
  const res = query('stories', s.token, {
    table: 'stories', orders: [{ column: 'created_at', ascending: false }], limit: 10,
  });
  if (!verify('stories', res, (r) => Array.isArray(json(r, 'data')))) return;
  for (const story of json(res, 'data')) {
    const p = query('stories', s.token, { table: 'profiles', filters: [eq('id', story.user_id)], single: 'single' });
    verify('stories', p, (r) => json(r, 'data.id') === story.user_id);
  }
};

// GroupChatScreen.handleSendMessage antra dalis: žinutė įrašoma į istoriją
const saveMessage = (s, user) => {
  const res = query('send_message', s.token, {
    table: 'messages', action: 'insert',
    payload: { group_id: user.groupId, author_id: s.userId, content: MESSAGE_TEXT, created_at: new Date().toISOString() },
  });
  verify('send_message', res, () => true);
};

// PublishRecipeScreen: receptas, ingredientai ir žingsniai
const publishRecipe = (s) => {
  const tag = `${exec.vu.idInTest}-${exec.vu.iterationInScenario}`;
  const recipe = query('publish_recipe', s.token, {
    table: 'recipes', action: 'insert', returning: true, single: 'single',
    payload: { user_id: s.userId, title: `Apkrovos receptas ${tag}`, story: 'Sukurta apkrovos testo metu.', tags: ['k6'] },
  });
  if (!verify('publish_recipe', recipe, (r) => typeof json(r, 'data.id') === 'string')) return;
  const recipeId = json(recipe, 'data.id');
  const ingredients = query('publish_recipe', s.token, {
    table: 'recipe_ingredients', action: 'insert',
    payload: ['200 g miltų', '2 kiaušiniai', '1 a. š. druskos'].map((ingredient, order_index) =>
      ({ recipe_id: recipeId, ingredient, order_index })),
  });
  verify('publish_recipe', ingredients, () => true);
  const steps = query('publish_recipe', s.token, {
    table: 'recipe_steps', action: 'insert',
    payload: ['Sumaišyti ingredientus.', 'Kepti 20 min.'].map((description, i) =>
      ({ recipe_id: recipeId, step_number: i + 1, description })),
  });
  verify('publish_recipe', steps, () => true);
};

// ---------- WebSocket ----------

const parse = (data) => {
  try { return JSON.parse(data); } catch { return null; }
};

// GroupChatScreen: prisijungimas prie kanalo room:<grupė> ir žinutės broadcast.
// Grąžina Promise, kuris išsipildo, kai žinutė pristatyta gavėjui arba baigėsi laikas.
const chat = (s, user) => new Promise((resolve) => {
  const channel = `room:${user.groupId}`;
  const id = `${exec.vu.idInTest}-${exec.vu.iterationInScenario}`;
  const sender = new WebSocket(`${WS_URL}?token=${s.token}`);
  const receiver = new WebSocket(`${WS_URL}?token=${s.token}`);
  const send = (socket, msg) => socket.send(JSON.stringify(msg));
  let opened = 0;
  let sentAt = 0;
  let done = false;
  let announce = null;

  const finish = (delivered, contentOk, reason) => {
    if (done) return;
    done = true;
    clearTimeout(timeout);
    if (announce) clearInterval(announce);
    const latency = Date.now() - sentAt;
    if (delivered) wsDeliveryMs.add(latency);
    if (!delivered) wsFail[reason].add(1);
    else if (latency > P95_LIMIT_MS) wsFail.late.add(1);
    wsDelivered.add(delivered && contentOk && latency <= P95_LIMIT_MS);
    opFailed.add(!(delivered && contentOk), { op: 'ws_message' });
    sender.close();
    receiver.close();
    resolve();
  };
  const timeout = setTimeout(() => {
    let reason = 'timeout_delivery';
    if (opened < 2) reason = 'timeout_open';
    else if (!sentAt) reason = 'timeout_ready';
    finish(false, false, reason);
  }, WS_TIMEOUT_MS);

  // Kai abu ryšiai atidaryti, abu prisijungia prie kanalo. Gavėjas kartoja „ready“, kol siuntėjas jį gauna:
  // tada abu tikrai yra kanale, ir galima matuoti pačios žinutės pristatymą.
  const onOpen = () => {
    opened += 1;
    if (opened < 2) return;
    send(sender, { type: 'join', channel });
    send(receiver, { type: 'join', channel });
    const ready = () => send(receiver, { type: 'broadcast', channel, event: 'ready', payload: { id } });
    ready();
    announce = setInterval(ready, READY_RETRY_MS);
  };

  sender.onopen = onOpen;
  receiver.onopen = onOpen;
  sender.onmessage = (e) => {
    const msg = parse(e.data);
    if (sentAt || msg?.event !== 'ready' || msg.payload?.id !== id) return;
    clearInterval(announce);
    announce = null;
    sentAt = Date.now();
    send(sender, {
      type: 'broadcast', channel, event: 'message',
      payload: { id, author_id: s.userId, content: MESSAGE_TEXT, created_at: new Date(sentAt).toISOString() },
    });
  };
  receiver.onmessage = (e) => {
    const msg = parse(e.data);
    if (msg?.event === 'message' && msg.payload?.id === id) finish(true, msg.payload.content === MESSAGE_TEXT);
  };
  for (const socket of [sender, receiver]) {
    socket.onerror = () => finish(false, false, 'error');
    socket.onclose = () => finish(false, false, 'closed');
  }
});

// ---------- scenarijus ----------

let session = null; // kiekvienas VU turi savo kopiją

export default async function () {
  const user = USERS[(exec.vu.idInTest - 1) % USERS.length];
  if (!session) {
    session = login(user);
    if (!session) {
      sleep(THINK_S);
      return;
    }
  }
  loadRecipes(session);
  loadStories(session);
  await chat(session, user);
  saveMessage(session, user);
  if (exec.vu.idInTest % 10 === 0) publishRecipe(session);
  sleep(THINK_S);
}

// ---------- rezultatai ----------

const value = (metrics, name, stat) => metrics[name]?.values?.[stat] ?? null;
const fmtMs = (v) => (v == null ? '      –' : `${v.toFixed(0).padStart(7)}`);
const fmtPct = (v) => (v == null ? '–' : `${(v * 100).toFixed(2)} %`);

export function handleSummary(data) {
  const m = data.metrics;
  const p95 = Object.fromEntries(OPS.map((op) => [op, value(m, `http_req_duration{op:${op}}`, 'p(95)')]));
  const result = {
    vus: VUS,
    ramp: RAMP,
    hold: HOLD,
    thinkS: THINK_S,
    p95,
    failedRate: value(m, 'op_failed', 'rate'),
    failedCount: value(m, 'op_failed', 'passes'),
    operations: (value(m, 'op_failed', 'passes') ?? 0) + (value(m, 'op_failed', 'fails') ?? 0),
    wsDeliveredRate: value(m, 'ws_delivered_1s', 'rate'),
    wsMessages: (value(m, 'ws_delivered_1s', 'passes') ?? 0) + (value(m, 'ws_delivered_1s', 'fails') ?? 0),
    wsP95: value(m, 'ws_delivery_ms', 'p(95)'),
    httpRequests: value(m, 'http_reqs', 'count'),
    httpRps: value(m, 'http_reqs', 'rate'),
    iterations: value(m, 'iterations', 'count'),
    wsFailures: Object.fromEntries(WS_FAIL_REASONS.map((r) => [r, value(m, `ws_fail_${r}`, 'count') ?? 0])),
  };
  result.criteria = {
    p95: OPS.every((op) => p95[op] == null || p95[op] <= P95_LIMIT_MS),
    failed: result.failedRate != null && result.failedRate <= MAX_FAILED_RATE,
    ws: result.wsDeliveredRate != null && result.wsDeliveredRate >= MIN_WS_DELIVERED_RATE,
  };
  result.passed = result.criteria.p95 && result.criteria.failed && result.criteria.ws;

  const yes = (ok) => (ok ? 'ATITINKA' : 'NEATITINKA');
  const lines = [
    '',
    `PAKOPA: ${VUS} VU (pasiekiama per ${RAMP}, laikoma ${HOLD})`,
    'HTTP operacija      p95, ms   (riba ≤ 1000 ms)',
    ...OPS.map((op) => `  ${op.padEnd(16)} ${fmtMs(p95[op])}   ${p95[op] == null ? 'nevykdyta' : yes(p95[op] <= P95_LIMIT_MS)}`),
    `Nesėkmingos operacijos: ${result.failedCount ?? 0} / ${result.operations} = ${fmtPct(result.failedRate)}   (riba ≤ 1 %)   ${yes(result.criteria.failed)}`,
    `WS žinučių pristatyta per ≤ 1000 ms: ${fmtPct(result.wsDeliveredRate)} iš ${result.wsMessages}   (riba ≥ 99 %)   ${yes(result.criteria.ws)}`,
    `WS nesėkmių priežastys: ${WS_FAIL_REASONS.map((r) => `${r}=${result.wsFailures[r]}`).join(', ')}`,
    `WS pristatymo p95: ${fmtMs(result.wsP95).trim()} ms;  HTTP užklausų: ${result.httpRequests ?? 0} (${(result.httpRps ?? 0).toFixed(1)}/s);  ciklų: ${result.iterations ?? 0}`,
    `PAKOPOS REZULTATAS: ${result.passed ? 'ĮVEIKTA' : 'NEĮVEIKTA'}`,
    '',
  ];
  const out = { stdout: lines.join('\n') };
  if (SUMMARY_FILE) out[SUMMARY_FILE] = JSON.stringify(result, null, 2);
  return out;
}
