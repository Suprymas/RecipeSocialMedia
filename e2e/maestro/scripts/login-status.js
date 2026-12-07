// API check for registration / login scenarios: does an account with
// CHECK_EMAIL + CHECK_PASSWORD exist? 200 = yes (record created), 400 = no.
const res = http.post(`${API_URL}/auth/login`, {
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: CHECK_EMAIL, password: CHECK_PASSWORD }),
});
output.loginStatus = res.status;
