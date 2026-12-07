# KD2 measurements: Time behaviour and User error protection

## Time behaviour (Laiko efektyvumas)

`services/perf.js` measures with `performance.now()` from the moment the list request is
sent until the list has been laid out on screen, and prints `[PERF] <list> items=<n> <ms> ms`.
Instrumented lists: Home → recipes (`HomeScreen.js`), Friends → Friends tab (`FriendsScreen.js`).

1. Start the backend and create the datasets (accounts `perf100@test.app`, `perf1000@test.app`, password `password`):
   ```bash
   npm run server            # in one terminal
   node e2e/seed-perf.mjs    # in another
   ```
2. On the emulator (`npm run emulator`, press `a`) log in as `perf100@test.app`.
   The `[PERF]` lines appear in the Expo terminal.
   - Recipes: tap Friends, then Home → one measurement. Repeat 10×.
   - Friends: open Friends → "Friends" tab, then tap Home and Friends again → one measurement. Repeat 10×.
3. Repeat with `perf1000@test.app`.

Web run (what the report numbers come from): `npx expo export -p web`, serve the `dist/` folder on
port 8081, then `python3 e2e/web/measure_time.py http://localhost:8081 time_results.json`.

## User error protection (Naudotojo apsauga nuo klaidų)

Maestro flows in `e2e/maestro/` (S1–S10), each with an API check through the backend.

```bash
npm run server
npm run emulator          # Expo Go on the emulator, Metro on 127.0.0.1:8081
maestro test e2e/maestro \
  -e API_URL=http://localhost:4000 \
  -e USER_EMAIL=e2e@test.app -e USER_PASSWORD=password123
```

Record a video of one flow: `maestro record e2e/maestro/s03-signup-invalid-email.yaml -e ...`.

Web run: `python3 e2e/web/user_error_protection.py http://localhost:8081 http://localhost:4000 uep_results.json`.
On the web, `e2e/webAlertShim.js` forwards `Alert.alert` to `window.alert`, because
react-native-web's `Alert.alert` does nothing; the shim is inactive on Android/iOS.
