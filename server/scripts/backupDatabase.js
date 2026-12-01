import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Prisma } from '@prisma/client';
import { prisma } from '../src/config/prisma.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKUPS_DIR = path.resolve(__dirname, '../backups');

function toDelegateName(modelName) {
  return modelName.charAt(0).toLowerCase() + modelName.slice(1);
}

function getTableName(model) {
  return model.dbName || model.name;
}

async function backupDatabase() {
  console.log('--- AMOGA DATABASE BACKUP STARTED ---');
  const startedAt = Date.now();

  if (!fs.existsSync(BACKUPS_DIR)) {
    fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  }

  const models = Prisma.dmmf.datamodel.models;

  // Verify all public tables are covered by Prisma models
  const pgTables = await prisma.$queryRaw`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
  `;
  const modelTableNames = new Set(models.map(getTableName));
  const uncoveredTables = pgTables
    .map((t) => t.tablename)
    .filter((name) => name !== '_prisma_migrations' && !modelTableNames.has(name));

  if (uncoveredTables.length > 0) {
    console.warn('WARNING: Uncovered tables not in Prisma schema:', uncoveredTables);
  }

  const data = {};
  const counts = {};
  let totalRows = 0;

  for (const model of models) {
    const delegate = toDelegateName(model.name);
    const tableName = getTableName(model);

    if (!prisma[delegate]) {
      throw new Error(`Prisma delegate not found for model ${model.name} (${delegate})`);
    }

    const rows = await prisma[delegate].findMany();
    data[model.name] = rows;
    counts[model.name] = rows.length;
    totalRows += rows.length;

    if (rows.length > 0) {
      console.log(`  ✓ ${model.name} (${tableName}): ${rows.length} rows`);
    }
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const payload = {
    meta: {
      createdAt: new Date().toISOString(),
      prismaVersion: Prisma.prismaVersion?.client || 'unknown',
      modelCount: models.length,
      totalRows,
      counts,
    },
    data,
  };

  // Custom replacer to safely serialize BigInt if any
  const jsonString = JSON.stringify(
    payload,
    (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
    2
  );

  const timestampedPath = path.join(BACKUPS_DIR, `amoga-backup-${timestamp}.json`);
  const latestPath = path.join(BACKUPS_DIR, 'latest-backup.json');

  fs.writeFileSync(timestampedPath, jsonString, 'utf8');
  fs.writeFileSync(latestPath, jsonString, 'utf8');

  const sizeMb = (Buffer.byteLength(jsonString, 'utf8') / (1024 * 1024)).toFixed(2);
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);

  console.log('--- BACKUP COMPLETE ---');
  console.log(`Total models: ${models.length}`);
  console.log(`Total rows backed up: ${totalRows}`);
  console.log(`Backup size: ${sizeMb} MB`);
  console.log(`Duration: ${elapsedSec}s`);
  console.log(`Saved to: ${timestampedPath}`);
  console.log(`Latest copy: ${latestPath}`);
}

backupDatabase()
  .catch((err) => {
    console.error('BACKUP FAILED:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
