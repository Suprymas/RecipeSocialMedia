"""Time behaviour measurement on the web build (Playwright + Chrome).

Reads the [PERF] lines that services/perf.js prints (performance.now() from the
moment the list request is sent until the list has been laid out on screen).

  python3 e2e/web/measure_time.py http://localhost:8081 results.json

Per dataset (100 and 1000 recipes / friends) and per CPU condition
(no throttling, 4x CPU slowdown like Lighthouse's mobile profile):
1 warm-up load (discarded) + 10 measured loads of each list.
"""
import json
import os
import re
import sys
import time

from playwright.sync_api import sync_playwright

APP = sys.argv[1] if len(sys.argv) > 1 else 'http://localhost:8081'
OUT = sys.argv[2] if len(sys.argv) > 2 else 'time_results.json'
RUNS = 10
DATASETS = [100, 1000]
CPU = {'none': 1, 'cpu4x': 4}
PERF = re.compile(r'\[PERF\] (\w+) items=(\d+) ([\d.]+) ms')


class Session:
    def __init__(self, browser, cpu_rate):
        self.ctx = browser.new_context(viewport={'width': 412, 'height': 915}, device_scale_factor=2.625,
                                       is_mobile=True, has_touch=True)
        self.page = self.ctx.new_page()
        self.perf = []
        self.pending = 0
        self.requests = 0
        self.page.on('console', self._console)
        self.page.on('dialog', lambda d: d.accept())
        self.page.on('request', self._req)
        self.page.on('requestfinished', self._done)
        self.page.on('requestfailed', self._done)
        if cpu_rate > 1:
            self.ctx.new_cdp_session(self.page).send('Emulation.setCPUThrottlingRate', {'rate': cpu_rate})

    def _console(self, msg):
        m = PERF.search(msg.text)
        if m:
            self.perf.append({'name': m[1], 'items': int(m[2]), 'ms': float(m[3]), 'requests': self.requests})

    def _req(self, r):
        if ':4000/' in r.url:
            self.pending += 1
            self.requests += 1

    def _done(self, r):
        if ':4000/' in r.url:
            self.pending -= 1

    def wait_perf(self, name, timeout=120):
        end = time.time() + timeout
        while time.time() < end:
            hits = [p for p in self.perf if p['name'] == name]
            if hits:
                self.perf = [p for p in self.perf if p is not hits[0]]
                return hits[0]
            self.page.wait_for_timeout(20)
        raise TimeoutError(name)

    def wait_idle(self, quiet_ms=400, timeout=120):
        end = time.time() + timeout
        quiet_since = None
        while time.time() < end:
            if self.pending == 0:
                quiet_since = quiet_since or time.time()
                if (time.time() - quiet_since) * 1000 >= quiet_ms:
                    return
            else:
                quiet_since = None
            self.page.wait_for_timeout(20)

    def tab(self, name):
        self.page.get_by_role('tab', name=re.compile(name)).click()

    def measure(self, name, before, trigger):
        before()
        self.wait_idle()
        self.perf.clear()
        self.requests = 0
        trigger()
        hit = self.wait_perf(name)
        self.wait_idle()
        return hit


def run(browser, n, cond):
    s = Session(browser, CPU[cond])
    pg = s.page
    pg.goto(APP)
    pg.get_by_placeholder('you@example.com').fill(f'perf{n}@test.app')
    pg.get_by_placeholder('••••••••').fill('password')
    pg.get_by_text('Log In', exact=True).click()
    s.wait_perf('recipes')  # first Home load after login = warm-up
    s.wait_idle()

    results = {'recipes': [], 'friends': []}
    # Recipes: leave Home and come back; Home reloads recipes on focus.
    for i in range(RUNS + 1):
        hit = s.measure('recipes', lambda: s.tab('Friends'), lambda: s.tab('Home'))
        if i:
            results['recipes'].append(hit)

    # Friends: open the Friends list tab once, then leave and come back.
    s.tab('Friends')
    s.wait_idle()
    labels = pg.get_by_text('Friends', exact=True)
    inner = [labels.nth(i) for i in range(labels.count())
             if not labels.nth(i).evaluate('e => !!e.closest("[role=tab]")')]
    inner[0].click()  # the "Friends" tab inside the screen, not the bottom tab
    for i in range(RUNS + 1):
        hit = s.measure('friends', lambda: (s.tab('Home'), s.wait_perf('recipes')), lambda: s.tab('Friends'))
        if i:
            results['friends'].append(hit)
    s.ctx.close()
    return results


def main():
    out = []
    with sync_playwright() as p:
        # HEADED=1 opens a visible Chrome window (for recording the video)
        headed = os.environ.get('HEADED', '0' if os.path.exists('/usr/bin/google-chrome') else '1') == '1'
        if os.path.exists('/usr/bin/google-chrome'):
            browser = p.chromium.launch(executable_path='/usr/bin/google-chrome', headless=not headed, slow_mo=250 if headed else 0)
        else:  # Windows / macOS: use the installed Google Chrome
            browser = p.chromium.launch(channel='msedge', headless=not headed, slow_mo=250 if headed else 0)
        print('Chrome', browser.version)
        for cond in CPU:
            for n in DATASETS:
                res = run(browser, n, cond)
                for lst, hits in res.items():
                    ms = [h['ms'] for h in hits]
                    print(f'{cond:6} {lst:8} N={n:5}  ' + ' '.join(f'{x:7.1f}' for x in ms)
                          + f'  | reqs={hits[0]["requests"]} items={hits[0]["items"]}')
                    out.append({'cpu': cond, 'list': lst, 'n': n, 'items': hits[0]['items'],
                                'requests': [h['requests'] for h in hits], 'ms': ms})
        browser.close()
    with open(OUT, 'w', encoding='utf-8') as f:
        json.dump(out, f, indent=1)


if __name__ == '__main__':
    main()
