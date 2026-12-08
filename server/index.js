'use strict';
const { buildConfig, loadEnvFile } = require('./config');
const { createApp } = require('./app');

if (Number(process.versions.node.split('.')[0]) < 18) {
  console.error(`Node.js 18 or newer is required (this is ${process.versions.node}).`);
  process.exit(1);
}

loadEnvFile();
const { config, problems, warnings } = buildConfig();
if (problems.length) {
  console.error('Cannot start. Fix these settings (environment variables or .env; see .env.example):');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
for (const w of warnings) console.warn(`[config] ${w}`);

const app = createApp({ config });
app.listen().then((port) => {
  console.log(`[web] ${config.labName} listening on http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${port}`);
  console.log(`[web] platform API: ${config.platform.apiUrl}`);
}).catch((e) => {
  console.error(`Could not start the web server: ${e.message}`);
  process.exit(1);
});

const stop = () => app.close().then(() => process.exit(0));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
