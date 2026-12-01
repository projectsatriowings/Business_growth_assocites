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

interface BackupPayload {
  meta: {
    version: number;
    exportedAt: string;
    sourceHost: string;
    totalRows: number;
    counts: Record<string, number>;
  };
  tables: Record<string, Record<string, unknown>[]>;
}

function parseArgs() {
  const args = process.argv.slice(2);
  let url: string | undefined;
  let file: string | undefined;
  let dryRun = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--url' && args[i + 1]) {
      url = args[++i];
    } else if (args[i] === '--file' && args[i + 1]) {
      file = args[++i];
    } else if (args[i] === '--dry-run') {
      dryRun = true;
    }
  }
  return { url, file, dryRun };
}

async function runRestore() {
  const { url, file, dryRun } = parseArgs();
  const dbUrl = url || process.env.DATABASE_URL;

  if (!dbUrl) {
    console.error('Error: Target DATABASE_URL is not set in server/.env or via --url');
    process.exit(1);
  }

  const backupFile = file
    ? path.resolve(file)
    : path.resolve(__dirname, '../backups/latest-backup.json');

  if (!fs.existsSync(backupFile)) {
    console.error(`Error: Backup file not found: ${backupFile}`);
    process.exit(1);
  }

  const raw = fs.readFileSync(backupFile, 'utf8');
  const payload = JSON.parse(raw) as BackupPayload;

  let targetHost = 'unknown';
  try {
    targetHost = new URL(dbUrl).hostname;
  } catch {
    // ignore URL parse error
  }

  console.log(`Backup file    : ${backupFile}`);
  console.log(`Exported at    : ${payload.meta.exportedAt}`);
  console.log(`Source host    : ${payload.meta.sourceHost}`);
  console.log(`Target host    : ${targetHost}`);
  console.log(`Expected rows  : ${payload.meta.totalRows}`);
  if (dryRun) {
    console.log('Mode           : DRY RUN (no writes will be performed)');
  }

  const prisma = new PrismaClient({
    datasources: { db: { url: dbUrl } },
  });

  try {
    await prisma.$connect();

    // Verify schema exists before writing
    try {
      await prisma.user.count();
    } catch {
      console.error('\nError: Target database does not have the Prisma schema tables yet.');
      console.error('Run `npx prisma db push` against the new DATABASE_URL first, then re-run restore.');
      process.exit(1);
    }

    const BATCH_SIZE = 200;
    let totalRestored = 0;
    let mismatches = 0;

    for (const modelName of MODEL_ORDER) {
      const rows = payload.tables[modelName] || [];
      const delegate = (
        prisma as unknown as Record<
          ModelName,
          {
            createMany: (args: { data: Record<string, unknown>[]; skipDuplicates?: boolean }) => Promise<{ count: number }>;
            count: () => Promise<number>;
          }
        >
      )[modelName];

      if (!dryRun && rows.length > 0) {
        for (let i = 0; i < rows.length; i += BATCH_SIZE) {
          const chunk = rows.slice(i, i + BATCH_SIZE);
          await delegate.createMany({
            data: chunk,
            skipDuplicates: true,
          });
        }
      }

      const targetCount = await delegate.count();
      const backupCount = rows.length;
      totalRestored += targetCount;

      if (!dryRun && targetCount < backupCount) {
        mismatches++;
        console.warn(`  [WARN] ${modelName}: backup=${backupCount}, target=${targetCount}`);
      } else {
        console.log(`  - ${modelName}: backup=${backupCount}, target=${targetCount}`);
      }
    }

    console.log('\nRestore summary:');
    console.log(`  Total rows in target DB : ${totalRestored}`);
    if (mismatches > 0) {
      console.warn(`  Warnings                : ${mismatches} table(s) had fewer rows than backup.`);
    } else {
      console.log('  Verification            : All table counts match or exceed backup.');
    }
  } finally {
    await prisma.$disconnect();
  }
}

runRestore().catch((err) => {
  console.error('\nRestore failed:', err);
  process.exit(1);
});
