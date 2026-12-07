// API check for recipe scenarios: number of recipes of the E2E user.
const login = json(http.post(`${API_URL}/auth/login`, {
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: USER_EMAIL, password: USER_PASSWORD }),
}).body);
const res = http.post(`${API_URL}/query`, {
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.session.access_token}` },
  body: JSON.stringify({ table: 'recipes', filters: [{ column: 'user_id', op: 'eq', value: login.user.id }] }),
});
output.recipes = json(res.body).data.length;
