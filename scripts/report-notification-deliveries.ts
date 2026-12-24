import { analyzeDeliveryJournal } from '../src/modules/notification/notification-delivery-report';

async function main(): Promise<void> {
  const directory = process.argv[2];
  if (!directory)
    throw new Error(
      'Usage: ts-node scripts/report-notification-deliveries.ts /absolute/private/journal-directory',
    );
  console.log(JSON.stringify(await analyzeDeliveryJournal(directory), null, 2));
}

void main().catch(() => {
  console.error(
    'Delivery journal report failed; check the private directory and file permissions',
  );
  process.exitCode = 1;
});
