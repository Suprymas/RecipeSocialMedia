// Creates the Time behaviour test datasets through the backend's own HTTP API.
//   node e2e/seed-perf.mjs [apiUrl]
// For each N in SIZES it creates the account perf<N>@test.app (password "password")
// with N recipes (5 ingredients, 3 steps each) and N accepted friends.
// Re-running is safe: an existing dataset is left as it is.

const API = (process.argv[2] || process.env.API_URL || 'http://localhost:4000').replace(/\/$/, '');
const SIZES = [100, 1000];
const PASSWORD = 'password';

const call = async (path, body, token) => {
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw Object.assign(new Error(json.error?.message), { status: res.status });
  return json;
};

const account = async (email, username) => {
  try {
    const { session } = await call('/auth/signup', { email, password: PASSWORD, options: { data: { username } } });
    return { token: session.access_token, id: session.user.id, created: true };
  } catch (e) {
    if (!/already registered/.test(e.message)) throw e;
    const { session } = await call('/auth/login', { email, password: PASSWORD });
    return { token: session.access_token, id: session.user.id, created: false };
  }
};

const query = (token, q) => call('/query', q, token).then((r) => r.data);

const chunks = (arr, size) => Array.from({ length: Math.ceil(arr.length / size) }, (_, i) => arr.slice(i * size, (i + 1) * size));

for (const n of SIZES) {
  const owner = await account(`perf${n}@test.app`, `perf_${n}`);
  if (!owner.created) {
    console.log(`perf${n}@test.app already exists, skipping`);
    continue;
  }

  const recipes = Array.from({ length: n }, (_, i) => ({
    id: crypto.randomUUID(), user_id: owner.id, title: `Test recipe ${i + 1}`,
    story: 'Generated for the time behaviour test.', tags: ['test'],
  }));
  for (const part of chunks(recipes, 200)) {
    await query(owner.token, { table: 'recipes', action: 'insert', payload: part });
    const ingredients = part.flatMap((r) => [1, 2, 3, 4, 5].map((k) => ({ recipe_id: r.id, ingredient: `Ingredient ${k}`, order_index: k - 1 })));
    const steps = part.flatMap((r) => [1, 2, 3].map((k) => ({ recipe_id: r.id, step_number: k, description: `Step ${k}` })));
    await query(owner.token, { table: 'recipe_ingredients', action: 'insert', payload: ingredients });
    await query(owner.token, { table: 'recipe_steps', action: 'insert', payload: steps });
  }

  const friendships = [];
  for (let i = 1; i <= n; i++) {
    const friend = await account(`perf${n}_friend${i}@test.app`, `friend_${n}_${i}`);
    friendships.push({ requester_id: owner.id, addressee_id: friend.id, status: 'accepted' });
  }
  for (const part of chunks(friendships, 200)) {
    await query(owner.token, { table: 'friendships', action: 'insert', payload: part });
  }
  console.log(`perf${n}@test.app: ${n} recipes, ${n} friends`);
}
