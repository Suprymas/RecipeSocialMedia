// Runs SonarScanner (Docker) against the local SonarQube started with `npm run sonar:start`.
// Works the same from PowerShell, cmd and bash. Needs SONAR_TOKEN in the environment.
//
// If `npm test` has written coverage reports, they are passed to SonarQube too. Their file paths
// are rewritten relative to the project with forward slashes, because the scanner runs in a
// Linux container where Windows paths cannot be found.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = process.cwd();
const REPORTS = ['coverage/server/lcov.info', 'coverage/app/lcov.info'];
const SONAR_LCOV = 'coverage/sonar-lcov.info';

if (!process.env.SONAR_TOKEN) {
  console.error('SONAR_TOKEN is not set. In PowerShell: $env:SONAR_TOKEN = "<token>"');
  process.exit(1);
}

const reports = REPORTS.filter((file) => fs.existsSync(file));
const args = [];
if (reports.length) {
  const merged = reports
    .map((file) => fs.readFileSync(file, 'utf8').replace(/^SF:(.*)$/gm, (_, source) =>
      `SF:${path.relative(root, path.resolve(root, source.trim())).split(path.sep).join('/')}`))
    .join('\n');
  fs.writeFileSync(SONAR_LCOV, merged);
  args.push(`-Dsonar.javascript.lcov.reportPaths=${SONAR_LCOV}`);
  console.log(`Coverage from ${reports.join(', ')} -> ${SONAR_LCOV}`);
} else {
  console.log('No coverage reports found; run `npm test` first to include coverage.');
}

const result = spawnSync('docker', [
  'run', '--rm',
  '-e', 'SONAR_HOST_URL=http://host.docker.internal:9000',
  '-e', 'SONAR_TOKEN',
  '-v', `${root}:/usr/src`,
  'sonarsource/sonar-scanner-cli',
  ...args,
], { stdio: 'inherit' });

if (result.error) {
  console.error(`Could not start docker: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
