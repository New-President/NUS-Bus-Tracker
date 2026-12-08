import { readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as esbuild from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const publicDir = path.join(root, 'public');

const jobs = [
  {
    name: 'CSS',
    inFile: path.join(publicDir, 'styles.css'),
    outFile: path.join(publicDir, 'styles.min.css'),
    options: {
      bundle: false,
      minify: true,
      legalComments: 'none',
      charset: 'utf8'
    }
  },
  {
    name: 'JS',
    inFile: path.join(publicDir, 'app.js'),
    outFile: path.join(publicDir, 'app.min.js'),
    wrapIife: true,
    options: {
      bundle: false,
      minify: true,
      legalComments: 'none',
      target: ['es2020'],
      charset: 'utf8'
    }
  }
];

for (const job of jobs) {
  const beforeBytes = statSync(job.inFile).size;
  const buildConfig = job.wrapIife
    ? {
        stdin: {
          contents: `(() => {\n${readFileSync(job.inFile, 'utf8')}\n})();`,
          resolveDir: publicDir,
          loader: 'js'
        },
        outfile: job.outFile,
        ...job.options
      }
    : {
        entryPoints: [job.inFile],
        outfile: job.outFile,
        ...job.options
      };
  await esbuild.build(buildConfig);
  const afterBytes = statSync(job.outFile).size;
  readFileSync(job.outFile, 'utf8');
  const pct = (((beforeBytes - afterBytes) / beforeBytes) * 100).toFixed(1);
  console.log(`Minified ${job.name}: ${path.basename(job.inFile)} (${beforeBytes} B) -> ${path.basename(job.outFile)} (${afterBytes} B, -${pct}%)`);
}

const checkResult = spawnSync(process.execPath, [path.join(root, 'scripts', 'check.js')], { stdio: 'inherit' });
if (checkResult.error || checkResult.status !== 0) {
  process.exit(checkResult.status || 1);
}
