import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const directory = path.dirname(fileURLToPath(import.meta.url));
const repository = path.resolve(directory, '../..');
const target = process.argv[2] ? path.resolve(repository, process.argv[2]) : path.join(repository, 'target', 'nas-service');
const binary = process.argv[3] ? path.resolve(repository, process.argv[3]) : path.join(target, 'linux', 'nas-service');
mkdirSync(target, { recursive: true });
const staged = mkdtempSync(path.join(target, 'ugos-stage-'));
const hash = filename => createHash('sha256').update(readFileSync(filename)).digest('hex');

function run(program, args) {
  const result = spawnSync(program, args, { cwd: repository, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${program} failed (${result.status}): ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

const releases = [
  {
    source: 'target/ota/0.2.42-x64/release.tmupdate',
    verifier: 'target/release-checks/0.2.42/verify-signed-windows.cjs',
    target: 'updates/release.tmupdate',
    platform: 'windows-x86_64',
  },
  {
    source: 'target/ota/0.2.42-linux-amd64/release.tmupdate',
    verifier: 'target/ubuntu/0.2.42-build/verify-signed-042.cjs',
    target: 'updates/linux-x86_64/release.tmupdate',
    platform: 'linux-x86_64',
  },
];

function stage(name, source) {
  const destination = path.join(staged, name);
  mkdirSync(path.dirname(destination), { recursive: true });
  copyFileSync(source, destination);
  return destination;
}

const verification = releases.map(release => {
  const report = JSON.parse(run(process.execPath, [release.verifier, release.source]));
  assert.equal(report.signatureVerified, true);
  assert.equal(report.version, '0.2.42');
  assert.equal(report.platform, release.platform);
  const destination = stage(release.target, path.join(repository, release.source));
  assert.equal(hash(destination), report.envelopeSha256);
  const { filename, ...verified } = report;
  return verified;
});

stage('nas-service', binary);
for (const script of ['provision.sh', 'acceptance.sh']) {
  const text = readFileSync(path.join(directory, script), 'utf8').replaceAll('\r\n', '\n');
  writeFileSync(path.join(staged, script), text, { mode: 0o600 });
}

const filename = path.join(staged, 'fixture.sqlite3');
const fixture = new DatabaseSync(filename);
fixture.exec(`
  PRAGMA journal_mode = DELETE;
  PRAGMA user_version = 1;
  CREATE TABLE sample (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
  INSERT INTO sample VALUES (42, 'TeamManager NAS acceptance');
  VACUUM;
`);
fixture.close();
const restored = new DatabaseSync(filename, { readOnly: true });
assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
assert.equal(restored.prepare('SELECT label FROM sample WHERE id = 42').get().label, 'TeamManager NAS acceptance');
restored.close();

const entries = ['nas-service', 'provision.sh', 'acceptance.sh', 'fixture.sqlite3', ...releases.map(release => release.target)];
const sha256s = entries.map(entry => `${hash(path.join(staged, entry))}  ${entry}`).join('\n');
writeFileSync(path.join(staged, 'SHA256SUMS'), `${sha256s}\n`);

const temporaryArchive = path.join(staged, 'bundle.tgz');
run('tar', ['-czf', temporaryArchive, '-C', staged, ...entries, 'SHA256SUMS']);
const listing = run('tar', ['-tf', temporaryArchive]).split(/\r?\n/);
assert.deepEqual(listing, [...entries, 'SHA256SUMS']);
const archive = path.join(target, 'bundle.tgz');
renameSync(temporaryArchive, archive);
copyFileSync(path.join(directory, 'compose.ugos.yaml'), path.join(target, 'compose.ugos.yaml'));
const evidence = {
  archiveSha256: hash(archive),
  fixtureSha256: hash(filename),
  fixtureIntegrityCheck: 'ok',
  fixtureRow: { id: 42, label: 'TeamManager NAS acceptance' },
  verification,
};
writeFileSync(path.join(target, 'ugos-bundle-verification.json'), `${JSON.stringify(evidence, null, 2)}\n`);
console.log(JSON.stringify(evidence, null, 2));
