# Kodo metrikų matavimas

Visos komandos leidžiamos projekto šakniniame aplanke. Įrankiai įdiegiami su `npm install`.

## 3 užduotis: ciklomatinis ir kognityvinis sudėtingumas

Įrankis: ESLint 9.39.5 + eslint-plugin-sonarjs 4.2.2, konfigūracija `metrics/complexity.config.js`
(riba 0, kad būtų parodyta kiekvienos funkcijos reikšmė).

```bash
npm run complexity                     # originali ESLint išvestis
npm run complexity:table -- --min 10   # tos pačios reikšmės surikiuotos lentelėje
```

`has a complexity of N` – ciklomatinis, `Cognitive Complexity from N` – kognityvinis.
Funkcijos, kurių kognityvinis sudėtingumas 0, kognityvinio pranešimo neturi.

## 4 užduotis: prižiūrimumas

Įrankis: SonarQube Community Build 26.10 (Docker), SonarScanner CLI 8.1, kokybės profilis Sonar way comprehensive.

Reikia įjungto Docker Desktop.

```bash
npm run sonar:start      # paleidžia SonarQube http://localhost:9000 (pirmą kartą ~1–2 min.)
```

1. Naršyklėje atidaryti http://localhost:9000 ir prisijungti.
2. Jei projekto dar nėra: sukurti projektą rankiniu būdu su raktu `hungrybear`
   ir jam priskirti kokybės profilį **Sonar way comprehensive** (Project Settings → Quality Profiles).
3. Sugeneruoti raktą: My Account → Security → Generate Token (tipas Global Analysis Token).
4. Paleisti analizę:

```bash
SONAR_TOKEN=<raktas> npm run sonar
```

Rezultatai: projekto puslapis → Overview → Maintainability, failų sąrašas – Measures → Maintainability.
Analizės nustatymai – `sonar-project.properties`.

## KD 2 dalis: konfidencialumas (Security → Confidentiality)

Metrika: ISO/IEC 25023 SCo-2-G „Data encryption correctness“ (https://www.iso.org/standard/35747.html):
`X = A / B × 100 %`, kur A – konfidencialūs elementai, nerasti tinklo sraute atviru tekstu, o B – visi perduoti konfidencialūs elementai.

Įrankiai:
- tcpdump (srauto fiksavimas): https://www.tcpdump.org/
- tshark / Wireshark (srauto analizė): https://www.wireshark.org/docs/man-pages/tshark.html
- Caddy (TLS atvirkštinis tarpinis serveris K2 konfigūracijai): https://caddyserver.com/docs/automatic-https
- Node.js srauto generatorius (fetch + ws): `metrics/confidentiality/traffic.cjs`

Reikia veikiančio Docker Desktop.

```bash
npm run confidentiality                 # TC1 (K1) ir TC2 (K2), po 100 operacijų
npm run confidentiality -- K2           # tik viena konfigūracija
npm run confidentiality -- --ops 1000   # kitas operacijų skaičius
```

Konfigūracijos:
- K1 – dabartinė sistema: klientas jungiasi tiesiai prie serverio per `http://` ir `ws://`;
- K2 – tas pats serveris už „Caddy“: `https://` ir `wss://` (`metrics/confidentiality/Caddyfile`).

Ką daro `metrics/confidentiality/run.cjs`:
1. Docker tinkle paleidžia serverį su tuščia DB (K2 atveju – ir „Caddy“).
2. Paleidžia tcpdump toje tinklo atkarpoje, prie kurios jungiasi klientas (K1 – serverio 4000 prievadas, K2 – „Caddy“ 443 prievadas).
3. Srauto generatorius atlieka N operacijų. Kiekvienoje operacijoje:
   - sukuriamas naudotojas su unikaliu slaptažodžiu `PSW-…` ir prisijungiama;
   - gautas žetonas naudojamas užklausose ir WebSocket ryšyje;
   - per WebSocket išsiunčiama ir per `/query` įrašoma žinutė `MSG-…`.

   Visų elementų reikšmės įrašomos, B = 3 × N.
4. tshark išrenka visų TCP srautų turinį, ir skriptas ieško kiekvienos reikšmės. Taip pat nustatoma TLS versija.
5. Išvedama lentelė. Rezultatai (JSON), `.pcap` ir elementų failai įrašomi į `metrics/confidentiality/results/`. `.pcap` galima atidaryti Wireshark ir parodyti video.

Testiniai atvejai:

| TC | Konfigūracija | Operacijų | B |
|---|---|---|---|
| TC1 | K1 http/ws | 100 | 300 |
| TC2 | K2 https/wss | 100 | 300 |

Atitikties reikalavimas: X = 100 % ir TLS ≥ 1.2 (OWASP ASVS V9, https://owasp.org/Top10/A02_2021-Cryptographic_Failures/).
K2 naudoja „Caddy“ vidinės CA sertifikatą, todėl generatorius sertifikato netikrina (tik testinėje aplinkoje).

## KD 2 dalis: išplėtojamumas (Flexibility → Scalability)

Įrankiai:
- Grafana k6: https://grafana.com/docs/k6/latest/
- Docker (serverio konfigūracijos A ir B su `--cpus`/`--memory` ribomis): https://docs.docker.com/engine/containers/resource_constraints/

Failai:
- k6 scenarijus: `metrics/scalability/load-test.js`;
- paleidimo skriptas: `metrics/scalability/run.cjs`.

Reikia:
- veikiančio Docker Desktop;
- k6 (`winget install GrafanaLabs.k6`). Jei k6 neįdiegtas, naudojamas `grafana/k6` Docker atvaizdas.

```bash
npm run scalability -- A        # A: 2 vCPU, 4 GB RAM (serveris http://localhost:4101)
npm run scalability -- B        # B: 4 vCPU, 8 GB RAM (serveris http://localhost:4102)
npm run scalability:report      # palygina paskutinius A ir B rezultatus, K = VU_B / VU_A
```

Ką daro `npm run scalability -- A`:
1. Paleidžia `server/` Docker konteineryje `node:22-alpine` su konfigūracijos ribomis ir tuščia DB.
2. Sukuria testinius duomenis:
   - tiek naudotojų, kiek VU pakopoje;
   - kiekvienam naudotojui po 2 receptus;
   - kas penktam naudotojui istoriją;
   - grupes po 10 narių.
3. Kiekvienai pakopai (50 → 100 → 200 → 400 VU) paleidžia k6: 30 s VU skaičius pasiekiamas, 3 min laikomas. Įveikus 400 VU, apkrova didinama po 200, kol pakopa neįveikiama.
4. Kas 10 s užrašo serverio konteinerio CPU ir atminties naudojimą (`docker stats`).
5. Sustoja ties pirma neįveikta pakopa, išveda lentelę ir rezultatus įrašo į `metrics/scalability/results/`.

Viena konfigūracija trunka apie 3,5 min kiekvienai pakopai (4 pakopos ≈ 15 min).

Kiekvienas VU atkartoja programėlės užklausas:
1. Prisijungia (`login`).
2. Užkrauna savo receptus (`recipes`): `/auth/user`, `recipes`, profilis kiekvienam receptui.
3. Užkrauna 10 naujausių istorijų (`stories`): `/auth/user`, `stories`, profilis kiekvienai istorijai.
4. Prisijungia prie grupės pokalbio per WebSocket ir siunčia žinutę (broadcast ir įrašas `messages`, `send_message`).
5. Kas dešimtas VU publikuoja receptą (`publish_recipe`).
6. Laukia 5 s.

Žinutės pristatymo laikas matuojamas tarp dviejų to paties kanalo ryšių: siuntėjo ir gavėjo.

Pakopa įveikta, jei:
- kiekvienos HTTP operacijos p95 ≤ 1000 ms;
- nesėkmingų operacijų ≤ 1 % (tikrinamas HTTP 200 ir atsakymo turinys, WS žinutės gavimas ir turinys);
- ≥ 99 % WS žinučių pristatoma per ≤ 1000 ms.

`VU_A` / `VU_B` – didžiausia įveikta pakopa, kai visos mažesnės taip pat įveiktos.
Reikalavimas: `K = VU_B / VU_A ≥ 1,5` ir `VU_B ≥ 400`.

Parinktys:
- trumpas bandymas: `npm run scalability -- A --steps 10,20 --hold 20s --ramp 5s --max-vus 20`;
- kitos: `--increment`, `--think`, `--k6 docker`, `--keep`.

k6 iš kito kompiuterio (kaip numatyta KD1):
1. Serverio kompiuteryje paleiskite `npm run scalability -- server A`.
2. k6 kompiuteryje paleiskite `npm run scalability -- A --target http://<serverio IP>:4101`.
