// Creates the E2E test account (ignores "already registered").
const res = http.post(`${API_URL}/auth/signup`, {
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: USER_EMAIL, password: USER_PASSWORD, options: { data: { username: 'e2e_user' } } }),
});
output.setupStatus = res.status;
