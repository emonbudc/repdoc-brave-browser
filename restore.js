// Runs before Brave starts: restore profile from DB, record boot count.
const fs = require('fs');
const { restore } = require('./backup');

restore().then(r => {
  const local = (() => { try { return +fs.readFileSync('/data/boot-count', 'utf8') || 0; } catch { return 0; } })();
  const boot = r.boot != null ? r.boot : local + 1;
  fs.writeFileSync('/data/boot-count', String(boot));
  fs.writeFileSync('/data/persistence.json', JSON.stringify({
    boot, restored: !!r.restored, db: r.boot != null, at: new Date().toISOString(),
  }));
  process.exit(0);
}).catch(e => { console.log('restore error', e.message); process.exit(0); });
