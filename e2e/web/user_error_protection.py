"""User error protection E2E run on the web build (Playwright + Chrome).

Same 10 scenarios as the Maestro flows in e2e/maestro/ (KD1 plan), plus two
extra exploratory cases. Each scenario starts from a clean browser context.
A scenario passes when all three KD1 criteria hold:
  1. no new record is created (checked through the backend API) / the user is not signed in;
  2. the user stays on the same form;
  3. a message names the wrong field or the reason.

  python3 e2e/web/user_error_protection.py http://localhost:8081 http://localhost:4000 results.json
"""
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

from playwright.sync_api import sync_playwright

APP = sys.argv[1] if len(sys.argv) > 1 else 'http://localhost:8081'
API = sys.argv[2] if len(sys.argv) > 2 else 'http://localhost:4000'
OUT = sys.argv[3] if len(sys.argv) > 3 else 'uep_results.json'
RUN = str(int(time.time()))[-6:]
USER = {'email': f'e2e_{RUN}@test.app', 'password': 'password123', 'username': f'e2e_user_{RUN}'}


# ---------- backend API checks ----------

def api(path, body, token=None):
    req = urllib.request.Request(f'{API}{path}', data=json.dumps(body).encode(), method='POST',
                                 headers={'Content-Type': 'application/json',
                                          **({'Authorization': f'Bearer {token}'} if token else {})})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        return e.code, json.load(e)


def login_status(email, password):
    """200 if an account with these credentials exists, 400 otherwise."""
    return api('/auth/login', {'email': email, 'password': password})[0]


def account_exists(email):
    """Real API probe: try to register the same e-mail again.
    'User already registered' -> the form created the account (True);
    200 -> it did not exist (False; the probe account is test data);
    400 'required' -> the e-mail is empty, so no account can exist (False).
    Any other answer (e.g. 500) is reported as an error, not as success."""
    status, body = api('/auth/signup', {'email': email, 'password': 'probe-pass-123'})
    msg = (body.get('error') or {}).get('message', '') if isinstance(body, dict) else ''
    if status == 400 and 'already registered' in msg:
        return True, f'POST /auth/signup -> 400 „{msg}“'
    if status == 200 or (status == 400 and 'required' in msg):
        return False, f'POST /auth/signup -> {status}' + (f' „{msg}“' if msg else '')
    raise RuntimeError(f'unexpected API answer {status} {msg}')


def token():
    return api('/auth/login', {'email': USER['email'], 'password': USER['password']})[1]['session']['access_token']


def recipe_count():
    t = token()
    uid = api('/auth/login', {'email': USER['email'], 'password': USER['password']})[1]['user']['id']
    return len(api('/query', {'table': 'recipes', 'filters': [{'column': 'user_id', 'op': 'eq', 'value': uid}]}, t)[1]['data'])


def username():
    t = token()
    uid = api('/auth/login', {'email': USER['email'], 'password': USER['password']})[1]['user']['id']
    return api('/query', {'table': 'profiles', 'filters': [{'column': 'id', 'op': 'eq', 'value': uid}]}, t)[1]['data'][0]['username']


# ---------- UI helpers ----------

class App:
    def __init__(self, browser):
        self.ctx = browser.new_context(viewport={'width': 412, 'height': 915}, is_mobile=True, has_touch=True)
        self.page = self.ctx.new_page()
        self.dialogs = []
        self.page.on('dialog', self._dialog)
        self.page.goto(APP)
        self.page.get_by_text('Welcome Back').wait_for()

    def _dialog(self, d):
        self.dialogs.append(d.message.replace('\n', ' | '))
        d.accept()

    def type(self, placeholder, text, nth=0):
        field = self.page.get_by_placeholder(placeholder).locator('visible=true').nth(nth)
        field.fill(text)

    def tap(self, text):
        self.page.get_by_text(text, exact=True).locator('visible=true').first.click()

    def settle(self, ms=1500):
        self.page.wait_for_timeout(ms)

    def visible(self, text):
        return self.page.get_by_text(text, exact=True).locator('visible=true').count() > 0

    def signed_in(self):
        return self.page.evaluate("() => !!localStorage.getItem('backend:session')")

    def login(self):
        self.type('you@example.com', USER['email'])
        self.type('••••••••', USER['password'])
        self.tap('Log In')
        self.page.get_by_role('tab', name=re.compile('Home')).wait_for()
        self.settle(800)
        self.dialogs.clear()

    def close(self):
        self.ctx.close()


# ---------- scenarios ----------
# Each returns (record_not_created, stayed_on_form, api_detail)

def sc_signup(email, password, existing=False):
    def run(app):
        app.tap('Sign Up')
        app.page.get_by_text('Create Account').wait_for()
        app.type('you@example.com', email)
        app.type('••••••••', password)
        app.tap('Sign Up')
        app.settle()
        stayed = app.visible('Create Account')
        if existing:  # the e-mail was registered before: check the old password still works, the new one does not
            old_ok, new_ok = login_status(email, USER['password']), login_status(email, password)
            return old_ok == 200 and new_ok == 400, stayed, f'login senu slaptažodžiu -> {old_ok}, nauju -> {new_ok}'
        exists, detail = account_exists(email)
        return not exists, stayed, detail
    return run


def sc_login(email, password):
    def run(app):
        app.type('you@example.com', email)
        app.type('••••••••', password)
        app.tap('Log In')
        app.settle()
        stayed = app.visible('Welcome Back') and not app.page.get_by_role('tab').count()
        return not app.signed_in(), stayed, f'session in storage: {app.signed_in()}'
    return run


def sc_recipe(title, ingredient, step):
    def run(app):
        app.login()
        app.page.get_by_role('tab', name=re.compile('Publish')).click()
        app.page.get_by_placeholder('Name of recipe').wait_for()
        before = recipe_count()
        app.type('Name of recipe', title)
        app.type('Choose ingredients', ingredient)
        app.type('description', step)
        app.tap('Post')
        app.settle(2000)
        after = recipe_count()
        stayed = app.page.get_by_placeholder('Name of recipe').is_visible()
        return after == before, stayed, f'recipes via /query: {before} -> {after}'
    return run


def sc_profile_name(app):
    app.login()
    before = username()
    app.page.get_by_role('tab', name=re.compile('Profile')).click()
    app.page.get_by_label('Open settings').click()
    app.tap('Profile Settings')
    field = app.page.get_by_placeholder('Enter username')
    field.wait_for()
    app.page.wait_for_function("() => document.querySelector('input[placeholder=\"Enter username\"]').value !== ''")
    field.fill('')
    app.tap('Save Changes')
    app.settle()
    after = username()
    return after == before, app.page.get_by_placeholder('Enter username').is_visible(), f'username via /query: "{before}" -> "{after}"'


SCENARIOS = [
    ('S1', 'Tuščias naudotojo vardas (profilio forma)', sc_profile_name),
    ('S2', 'Registracija: tuščias el. paštas', sc_signup('', 'password123')),
    ('S3', 'Registracija: netinkamas el. pašto formatas', sc_signup(f'neteisingas-pastas-{RUN}', 'password123')),
    ('S4', 'Registracija: tuščias slaptažodis', sc_signup(f's4_{RUN}@test.app', '')),
    ('S5', 'Prisijungimas: tuščias el. paštas', sc_login('', USER['password'])),
    ('S6', 'Prisijungimas: tuščias slaptažodis', sc_login(USER['email'], '')),
    ('S7', 'Prisijungimas: neteisingi duomenys', sc_login(USER['email'], 'wrongpass1')),
    ('S8', 'Receptas: tuščias pavadinimas', sc_recipe('', 'Miltai', 'Sumaišyti')),
    ('S9', 'Receptas: trūksta ingrediento', sc_recipe('Blynai', '', 'Sumaišyti')),
    ('S10', 'Receptas: tuščias gaminimo aprašymas', sc_recipe('Blynai', 'Miltai', '')),
    ('P1', 'Papildomas: pavadinimas tik iš tarpų', sc_recipe('   ', 'Miltai', 'Sumaišyti')),
    ('P2', 'Papildomas: jau registruotas el. paštas', sc_signup(USER['email'], 'kitas123', existing=True)),
]

# a message counts if it names the reason or the field (not a success message)
REASON = re.compile(r'fill in|required|at least|invalid|already|incorrect|wrong|email|password', re.I)


def main():
    status, body = api('/auth/signup', {'email': USER['email'], 'password': USER['password'],
                                         'options': {'data': {'username': USER['username']}}})
    assert status == 200, body
    results = []
    with sync_playwright() as p:
        # HEADED=1 opens a visible Chrome window (for recording the video)
        headed = os.environ.get('HEADED', '0' if os.path.exists('/usr/bin/google-chrome') else '1') == '1'
        if os.path.exists('/usr/bin/google-chrome'):
            browser = p.chromium.launch(executable_path='/usr/bin/google-chrome', headless=not headed, slow_mo=250 if headed else 0)
        else:  # Windows / macOS: use the installed Google Chrome
            browser = p.chromium.launch(channel='msedge', headless=not headed, slow_mo=250 if headed else 0)
        for sid, name, run in SCENARIOS:
            app = App(browser)
            try:
                no_record, stayed, detail = run(app)
            except Exception as e:  # a crash in a scenario counts as a failure
                no_record, stayed, detail = False, False, f'error: {e}'
            msg = ' / '.join(app.dialogs) or '(nėra pranešimo)'
            has_msg = any(REASON.search(d) and 'Success' not in d for d in app.dialogs)
            ok = no_record and stayed and has_msg
            results.append({'id': sid, 'scenario': name, 'record_not_created': no_record, 'stayed_on_form': stayed,
                            'message': msg, 'message_ok': has_msg, 'api': detail, 'passed': ok})
            print(f"{sid:4} {'PASS' if ok else 'FAIL'}  {name:48} | {msg:55} | {detail} | stayed={stayed}")
            app.close()
        browser.close()
    main10 = [r for r in results if r['id'].startswith('S')]
    print(f"\nKD1 scenarijai: {sum(r['passed'] for r in main10)}/10 = {sum(r['passed'] for r in main10) * 10} %")
    with open(OUT, 'w', encoding='utf-8') as f:
        json.dump({'user': USER['email'], 'results': results}, f, indent=1, ensure_ascii=False)


if __name__ == '__main__':
    main()
