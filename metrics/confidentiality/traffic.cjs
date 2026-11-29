// Srauto generatorius konfidencialumo (SCo-2-G) matavimui. Leidžiamas Docker konteineryje (žr. run.cjs).
//
//   node traffic.cjs <serverio URL> <operacijų skaičius> <rezultatų failas> <paleidimo žymė>
//
// Kiekviena operacija siunčia 3 unikalius konfidencialius elementus, kurių reikšmės įrašomos į rezultatų failą:
//   password – slaptažodis (POST /auth/signup ir POST /auth/login turinyje);
//   token    – sesijos žetonas (login atsakyme, Authorization antraštėje, WebSocket adrese ?token=);
//   message  – grupės žinutė (WebSocket broadcast ir POST /query turinyje).
// Grupės savininkas laiko atvirą WebSocket ryšį, todėl serveris kiekvieną žinutę persiunčia ir jam.
const fs = require('node:fs');
const WebSocket = require('ws');

const [base, opsArg, outFile, runId] = process.argv.slice(2);
const ops = Number(opsArg);
const wsBase = `${base.replace(/^http/, 'ws')}/realtime`;
const wsOptions = { rejectUnauthorized: false }; // K2: testinis „Caddy“ sertifikatas (tls internal)

const api = async (path, body, token) => {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${JSON.stringify(json.error ?? json)}`);
  return json;
};
const query = (token, q) => api('/query', { filters: [], orders: [], ...q }, token);

const openSocket = (token) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`${wsBase}?token=${token}`, wsOptions);
  ws.once('open', () => resolve(ws));
  ws.once('error', reject);
});

const waitForServer = async () => {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch { /* dar nepasileido */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Serveris ${base} neatsako`);
};

const main = async () => {
  await waitForServer();

  // Grupės savininkas ir jo atviras ryšys (gavėjas)
  const ownerEmail = `owner-${runId}@conf.test`;
  const owner = (await api('/auth/signup', { email: ownerEmail, password: `owner-${runId}` })).session;
  const ownerId = owner.user.id;
  const group = await query(owner.access_token, {
    table: 'groups', action: 'insert', returning: true, single: 'single', columns: '*',
    payload: { name: 'Konfidencialumo testas', created_by: ownerId },
  });
  const groupId = group.data.id;
  const channel = `room:${groupId}`;
  await query(owner.access_token, { table: 'group_members', action: 'insert', payload: { group_id: groupId, user_id: ownerId, role: 'owner' } });
  const listener = await openSocket(owner.access_token);
  const received = new Set();
  listener.on('message', (raw) => {
    try { received.add(JSON.parse(raw).payload?.content); } catch { /* ne JSON */ }
  });
  listener.send(JSON.stringify({ type: 'join', channel }));

  const markers = [];
  let delivered = 0;
  for (let i = 0; i < ops; i++) {
    const n = String(i + 1).padStart(4, '0');
    const email = `user-${runId}-${n}@conf.test`;
    const password = `PSW-${runId}-${n}`;
    const message = `MSG-${runId}-${n}`;

    await api('/auth/signup', { email, password });
    const { session } = await api('/auth/login', { email, password });
    const token = session.access_token;
    await query(owner.access_token, { table: 'group_members', action: 'insert', payload: { group_id: groupId, user_id: session.user.id } });

    // GroupChatScreen: broadcast per WebSocket, tada įrašas į messages per /query
    const ws = await openSocket(token);
    ws.send(JSON.stringify({ type: 'join', channel }));
    ws.send(JSON.stringify({ type: 'broadcast', channel, event: 'message', payload: { author_id: session.user.id, content: message } }));
    await query(token, { table: 'messages', action: 'insert', payload: { group_id: groupId, author_id: session.user.id, content: message } });
    for (let t = 0; t < 40 && !received.has(message); t++) await new Promise((r) => setTimeout(r, 25));
    if (received.has(message)) delivered++;
    ws.close();

    markers.push({ type: 'password', value: password }, { type: 'token', value: token }, { type: 'message', value: message });
    if ((i + 1) % 100 === 0) console.log(`  atlikta operacijų: ${i + 1}/${ops}`);
  }
  listener.close();
  fs.writeFileSync(outFile, JSON.stringify({ base, ops, delivered, markers }, null, 2));
  console.log(`  srautas sugeneruotas: ${ops} operacijų, ${markers.length} elementų, žinučių pristatyta gavėjui: ${delivered}/${ops}`);
};

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
