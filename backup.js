// Profile persistence: FlyNode containers have no persistent volume, so the
// Brave profile is backed up (encrypted) to the app's PostgreSQL database
// and restored on boot. Encryption key derives from CDP_TOKEN (or
// BACKUP_KEY if set); changing that token makes old backups unreadable.
const crypto = require('crypto');
const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');
const exec = promisify(execFile);

const PROFILE = process.env.PROFILE_DIR || '/data/profile';
const TMP_TAR = '/tmp/profile-backup.tar.gz';
const TMP_ENC = '/tmp/profile-backup.enc';

function dbConfig() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRESQL_URL;
  if (url) return { connectionString: url };
  const host = process.env.DB_HOST || process.env.PGHOST || process.env.POSTGRES_HOST;
  if (!host) return null;
  return {
    host,
    port: +(process.env.DB_PORT || process.env.PGPORT || process.env.POSTGRES_PORT || 5432),
    database: process.env.DB_NAME || process.env.DB_DATABASE || process.env.PGDATABASE || process.env.POSTGRES_DB,
    user: process.env.DB_USER || process.env.DB_USERNAME || process.env.PGUSER || process.env.POSTGRES_USER,
    password: process.env.DB_PASSWORD || process.env.PGPASSWORD || process.env.POSTGRES_PASSWORD,
  };
}

let pool = null;
function getPool() {
  const cfg = dbConfig();
  if (!cfg) return null;
  if (!pool) {
    const { Pool } = require('pg');
    pool = new Pool({ ...cfg, max: 2, connectionTimeoutMillis: 10000 });
  }
  return pool;
}

function key() {
  const secret = process.env.BACKUP_KEY || process.env.CDP_TOKEN || process.env.VNC_PASSWORD || process.env.DATABASE_URL || process.env.DB_PASSWORD;
  if (!secret) return null;
  return crypto.createHash('sha256').update('repdoc-brave-browser:' + secret).digest();
}

function encrypt(buf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(buf), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]);
}

function decrypt(buf) {
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]);
}

async function ensureTable(p) {
  await p.query(`CREATE TABLE IF NOT EXISTS profile_backup (
    id INT PRIMARY KEY, data BYTEA, boot INT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
}

// Restore profile + return persistent boot count. Called before Brave starts.
async function restore() {
  const p = getPool();
  if (!p || !key()) { console.log('persistence: no database/key, profile is ephemeral'); return { boot: null, restored: false }; }
  try {
    await ensureTable(p);
    const up = await p.query(
      `INSERT INTO profile_backup (id, boot) VALUES (1, 1)
       ON CONFLICT (id) DO UPDATE SET boot = profile_backup.boot + 1
       RETURNING boot, data IS NOT NULL AS has_data, octet_length(data) AS bytes`);
    const { boot, has_data, bytes } = up.rows[0];
    let restored = false;
    if (has_data && bytes > 0) {
      const row = await p.query('SELECT data FROM profile_backup WHERE id = 1');
      fs.writeFileSync(TMP_TAR, decrypt(row.rows[0].data));
      fs.mkdirSync(PROFILE, { recursive: true });
      await exec('tar', ['-xzf', TMP_TAR, '-C', PROFILE]);
      restored = true;
      console.log(`persistence: profile restored (${bytes} bytes encrypted), boot ${boot}`);
    } else {
      console.log(`persistence: no backup yet, boot ${boot}`);
    }
    return { boot, restored };
  } catch (e) {
    console.log('persistence: restore failed:', e.message);
    return { boot: null, restored: false, error: e.message };
  }
}

const EXCLUDES = [
  'Cache', 'Code Cache', 'GPUCache', 'ShaderCache', 'GrShaderCache',
  'Service Worker/CacheStorage', 'Service Worker/ScriptCache',
  'Crashpad', 'component_crx_cache', 'extensions_crx_cache',
  'BrowserMetrics', 'Safe Browsing', 'CertificateRevocation',
  'OriginTrials', 'Crowd Deny', 'FileTypePolicies', 'MEIPreload',
  'ZxcvbnData', 'Subresource Filter', 'segmentation_platform',
  'Default/Cache', 'Default/Code Cache', 'Default/GPUCache',
  'Default/Service Worker/CacheStorage', 'Default/Service Worker/ScriptCache',
  'Default/Application Cache', 'Default/blob_storage',
];

let backingUp = false;
let lastBackupAt = null;
let lastBackupBytes = 0;

async function backup(reason) {
  const p = getPool();
  if (!p || !key() || backingUp) return false;
  if (!fs.existsSync(PROFILE + '/Default')) return false;
  backingUp = true;
  try {
    const args = ['-czf', TMP_TAR, '--warning=no-file-changed', '--ignore-failed-read'];
    for (const x of EXCLUDES) args.push('--exclude=./' + x, '--exclude=' + x);
    args.push('-C', PROFILE, '.');
    await exec('tar', args).catch(e => {
      // tar exits 1 when files change while reading (Chrome running); the
      // archive is still usable. Only fail if no archive was produced.
      if (!fs.existsSync(TMP_TAR) || fs.statSync(TMP_TAR).size === 0) throw e;
    });
    const enc = encrypt(fs.readFileSync(TMP_TAR));
    await ensureTable(p);
    await p.query(
      `INSERT INTO profile_backup (id, data, updated_at) VALUES (1, $1, now())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, [enc]);
    lastBackupAt = new Date().toISOString();
    lastBackupBytes = enc.length;
    console.log(`persistence: profile backed up (${reason}, ${enc.length} bytes encrypted)`);
    return true;
  } catch (e) {
    console.log('persistence: backup failed:', e.message);
    return false;
  } finally {
    backingUp = false;
    try { fs.unlinkSync(TMP_TAR); } catch {}
  }
}

function status() {
  return {
    db: !!dbConfig(),
    lastBackupAt,
    lastBackupBytes,
  };
}

module.exports = { restore, backup, status };
