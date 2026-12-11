// The tests need Node 24 (package.json "engines"). npm test runs this file before the test runner starts, and
// test/support/offline.ts imports it, so a direct `node --test` run under an older Node stops too. Plain JavaScript,
// so any Node version can run it.
const major = Number(process.versions.node.split(".")[0]);
if (major < 24) {
  process.stderr.write(`npm test needs Node 24 or later (package.json "engines"); this is Node ${process.versions.node}.\n`);
  process.exit(1);
}
