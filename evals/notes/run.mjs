import process from 'node:process';
import { readFileSync } from 'node:fs';
import { loadNotesDataset } from './dataset.mjs';
import { scoreRecordings } from './score.mjs';

// Sale 0 si pasan todos los umbrales, 1 si falla alguno y 2 si la grabación (o el dataset) es inválida.
try {
  const files = process.argv.slice(2);
  if (files.length !== 1 && files.length !== 3) {
    throw new Error('Uso: node evals/notes/run.mjs grabacion.json [grabacion-2.json grabacion-3.json]');
  }
  const recordings = files.map((file) => JSON.parse(readFileSync(file, 'utf8')));
  const report = scoreRecordings(loadNotesDataset({ requireCounts: true }), recordings);
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  process.exitCode = report.passed ? 0 : 1;
} catch (error) {
  process.stderr.write(error.message + '\n');
  process.exitCode = 2;
}
