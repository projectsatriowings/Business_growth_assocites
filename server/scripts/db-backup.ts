import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { PrismaClient } from '@prisma/client';

dotenv.config({ path: path.resolve(__dirname, '../.env') });

// Ordered topologically by foreign-key dependencies (parents before children)
const MODEL_ORDER = [
  'user',
  'systemSetting',
  'serviceItem',
  'companyResource',
  'commissionRangeConfig',
  'emailDeliveryLog',
  'registrationOtp',
  'client',
  'notification',
  'auditLog',
  'passwordResetToken',
  'enquiry',
  'contactActivity',
  'quotation',
  'quotationReminder',
  'workOrder',
  'payment',
  'technicalProject',
  'projectMilestone',
  'projectFeedback',
  'commission',
  'commissionRateConfig',
  'finalPaymentFollowUp',
  'projectDeliverable',
  'commissionRateHistory',
] as const;

type ModelName = (typeof MODEL_ORDER)[number];

function parseArgs() {
  const args = process.argv.slice(2);
  let url: string | undefined;
  let outFile: string | undefined;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--url' && args[i + 1]) {
      url = args[++i];
    } else if (args[i] === '--out' && args[i + 1]) {
      outFile = args[++i];
    }
  }
  return { url, outFile };
}

async function runBackup() {
  const { url, outFile } = parseArgs();
  const dbUrl = url || process.env.DATABASE_URL;

  if (!dbUrl) {
    console.error('Error: DATABASE_URL is not set in server/.env or via --url');
    process.exit(1);
  }

  let parsedHost = 'unknown';
  try {
    parsedHost = new URL(dbUrl).hostname;
  } catch {
    // ignore URL parse error
  }

  console.log(`Connecting to database host: ${parsedHost}...`);
  const prisma = new PrismaClient({
    datasources: { db: { url: dbUrl } },
  });

  try {
    await prisma.$connect();

    const tables: Record<string, unknown[]> = {};
    const counts: Record<string, number> = {};
    let totalRows = 0;

    for (const modelName of MODEL_ORDER) {
      const delegate = (prisma as unknown as Record<ModelName, { findMany: () => Promise<unknown[]> }>)[modelName];
      const rows = await delegate.findMany();
      tables[modelName] = rows;
      counts[modelName] = rows.length;
      totalRows += rows.length;
      console.log(`  - ${modelName}: ${rows.length} rows`);
    }

    const backupPayload = {
      meta: {
        version: 1,
        exportedAt: new Date().toISOString(),
        sourceHost: parsedHost,
        totalRows,
        counts,
      },
      tables,
    };

    const backupsDir = path.resolve(__dirname, '../backups');
    fs.mkdirSync(backupsDir, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const targetPath = outFile
      ? path.resolve(outFile)
      : path.join(backupsDir, `bga-backup-${timestamp}.json`);
    const latestPath = path.join(backupsDir, 'latest-backup.json');

    const serialized = JSON.stringify(backupPayload, null, 2);
    fs.writeFileSync(targetPath, serialized, 'utf8');
    fs.writeFileSync(latestPath, serialized, 'utf8');

    console.log('\nBackup completed successfully!');
    console.log(`  Total tables : ${MODEL_ORDER.length}`);
    console.log(`  Total rows   : ${totalRows}`);
    console.log(`  Saved file   : ${targetPath}`);
    console.log(`  Latest copy  : ${latestPath}`);
  } finally {
    await prisma.$disconnect();
  }
}

runBackup().catch((err) => {
  console.error('\nBackup failed:', err);
  process.exit(1);
});
