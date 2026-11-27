import process from 'node:process';
import { readFileSync } from 'node:fs';
import { loadDataset } from './dataset.mjs';
import { scoreRecordings } from './score.mjs';

try {
  const files = process.argv.slice(2);
  if (files.length !== 1 && files.length !== 3) {
    throw new Error('Usage: node evals/explore/run.mjs recording.json [recording-2.json recording-3.json]');
  }
  const recordings = files.map((file) => JSON.parse(readFileSync(file, 'utf8')));
  const report = scoreRecordings(loadDataset(), recordings);
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  process.exitCode = report.passed ? 0 : 1;
} catch (error) {
  process.stderr.write(error.message + '\n');
  process.exitCode = 2;
}
