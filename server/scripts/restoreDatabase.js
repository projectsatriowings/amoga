import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Prisma } from '@prisma/client';
import { prisma } from '../src/config/prisma.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_BACKUP_PATH = path.resolve(__dirname, '../backups/latest-backup.json');
const BATCH_SIZE = 500;

function toDelegateName(modelName) {
  return modelName.charAt(0).toLowerCase() + modelName.slice(1);
}

/**
 * Topologically sort Prisma models so parent tables are inserted before child tables.
 */
function getTopologicalOrder(models) {
  const modelMap = new Map(models.map((m) => [m.name, m]));
  const deps = new Map();

  for (const model of models) {
    const parents = new Set();
    for (const field of model.fields) {
      if (
        field.kind === 'object' &&
        field.relationFromFields &&
        field.relationFromFields.length > 0 &&
        field.type !== model.name
      ) {
        parents.add(field.type);
      }
    }
    deps.set(model.name, parents);
  }

  const visited = new Set();
  const visiting = new Set();
  const ordered = [];

  function visit(name) {
    if (visited.has(name)) return;
    if (visiting.has(name)) {
      // Cycle detected (e.g., mutual optional FKs); break cycle gracefully
      return;
    }
    visiting.add(name);
    for (const parent of deps.get(name) || []) {
      if (modelMap.has(parent)) {
        visit(parent);
      }
    }
    visiting.delete(name);
    visited.add(name);
    ordered.push(modelMap.get(name));
  }

  for (const model of models) {
    visit(model.name);
  }

  return ordered;
}

/**
 * Convert serialized JSON values back to types expected by Prisma createMany.
 */
function normalizeRowForPrisma(row, model) {
  const normalized = { ...row };
  for (const field of model.fields) {
    if (!(field.name in normalized)) continue;
    const val = normalized[field.name];
    if (val === null || val === undefined) continue;

    if (field.type === 'DateTime' && typeof val === 'string') {
      normalized[field.name] = new Date(val);
    } else if (field.type === 'BigInt' && (typeof val === 'string' || typeof val === 'number')) {
      normalized[field.name] = BigInt(val);
    } else if (field.type === 'Json' && val !== null) {
      normalized[field.name] = val;
    }
  }
  return normalized;
}

async function restoreDatabase() {
  const args = process.argv.slice(2);
  const cleanMode = args.includes('--clean');
  const fileArg = args.find((a) => !a.startsWith('--'));
  const backupPath = fileArg ? path.resolve(process.cwd(), fileArg) : DEFAULT_BACKUP_PATH;

  if (!fs.existsSync(backupPath)) {
    throw new Error(`Backup file not found: ${backupPath}`);
  }

  console.log('--- AMOGA DATABASE RESTORE STARTED ---');
  console.log(`Reading backup: ${backupPath}`);
  const startedAt = Date.now();

  const raw = fs.readFileSync(backupPath, 'utf8');
  const backup = JSON.parse(raw);
  const data = backup.data || {};

  const models = Prisma.dmmf.datamodel.models;
  const orderedModels = getTopologicalOrder(models);

  if (cleanMode) {
    console.log('Clean mode enabled: truncating existing tables in reverse dependency order...');
    for (const model of [...orderedModels].reverse()) {
      const tableName = model.dbName || model.name;
      await prisma.$executeRawUnsafe(`TRUNCATE TABLE "${tableName}" CASCADE`);
    }
  }

  let totalInserted = 0;

  for (const model of orderedModels) {
    const rows = data[model.name];
    if (!Array.isArray(rows) || rows.length === 0) continue;

    const delegate = toDelegateName(model.name);
    const normalizedRows = rows.map((r) => normalizeRowForPrisma(r, model));

    for (let i = 0; i < normalizedRows.length; i += BATCH_SIZE) {
      const batch = normalizedRows.slice(i, i + BATCH_SIZE);
      await prisma[delegate].createMany({
        data: batch,
        skipDuplicates: true,
      });
    }

    totalInserted += rows.length;
    console.log(`  ✓ ${model.name}: restored ${rows.length} rows`);
  }

  // Verify row counts
  console.log('--- VERIFYING RESTORED ROW COUNTS ---');
  let mismatches = 0;
  for (const model of orderedModels) {
    const expected = Array.isArray(data[model.name]) ? data[model.name].length : 0;
    if (expected === 0) continue;

    const delegate = toDelegateName(model.name);
    const actual = await prisma[delegate].count();
    if (actual < expected) {
      console.warn(`  ⚠ ${model.name}: expected ${expected}, found ${actual}`);
      mismatches += 1;
    }
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  console.log('--- RESTORE COMPLETE ---');
  console.log(`Total rows processed: ${totalInserted}`);
  console.log(`Verification mismatches: ${mismatches}`);
  console.log(`Duration: ${elapsedSec}s`);
}

restoreDatabase()
  .catch((err) => {
    console.error('RESTORE FAILED:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
