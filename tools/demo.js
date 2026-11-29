'use strict';
// Runs the whole app on this computer with nothing real behind it:
// a local test broker, a simulated plant and a mock of the platform API.
// Useful to see the interface and to try changes. Start with:  npm run demo
//
// To feed the page from your own Python script instead of the simulated
// plant:  npm run demo -- --no-sim  and publish to mqtt://127.0.0.1:1883
// (no TLS, no password), e.g.  python tools/fake_plant.py --local

const { createApp } = require('../server/app');
const { buildConfig } = require('../server/config');
const { createBroker } = require('./dev-broker');
const { createSimPlant } = require('./sim-plant');
const { createMockPlatform } = require('./mock-platform');

async function startDemo({
  port = Number(process.env.PORT) || 3000,
  brokerPort: wantedBrokerPort = Number(process.env.DEMO_BROKER_PORT) || 1883,
  simulate = true,
  speed = Number(process.env.SIM_SPEED) || 3,
  log = console,
} = {}) {
  const broker = createBroker();
  const brokerPort = await broker.listen(wantedBrokerPort, '127.0.0.1');
  const mock = createMockPlatform();
  const mockPort = await mock.listen();
  const sim = simulate ? createSimPlant({ url: `mqtt://127.0.0.1:${brokerPort}`, speed }) : null;

  const { config } = buildConfig({
    PORT: String(port),
    HOST: '127.0.0.1',
    LAB_NAME: 'RLAB Heater Plant - FIUBA (demo)',
    PLATFORM_API_URL: `http://127.0.0.1:${mockPort}/api/v1`,
    LAB_ID: mock.LAB_ID,
    MQTT_URL: `mqtt://127.0.0.1:${brokerPort}`,
    SERVICE_EMAIL: 'servicio@demo.test',
    SERVICE_PASSWORD: 'servicio',
    STAFF_EMAILS: 'docente@demo.test',
    MODE_TRANSITIONS: process.env.MODE_TRANSITIONS || 'sequential',
  });
  config.demo = {
    accounts: [
      { label: 'Ana (turno activo)', email: 'ana@demo.test', password: 'demo' },
      { label: 'Bruno (turno mañana)', email: 'bruno@demo.test', password: 'demo' },
      { label: 'Carla (pendiente de aprobación)', email: 'carla@demo.test', password: 'demo' },
      { label: 'Docente', email: 'docente@demo.test', password: 'demo' },
    ],
    links: [
      { label: 'Enlace activo', token: 'demo-link-activo' },
      { label: 'Enlace fuera de horario', token: 'demo-link-fuera-de-horario' },
      { label: 'Enlace vencido', token: 'demo-link-vencido' },
    ],
  };
  const app = createApp({ config, log });
  const webPort = await app.listen(port, '127.0.0.1');
  return {
    app, broker, mock, sim, brokerPort, url: `http://127.0.0.1:${webPort}`,
    close: async () => { if (sim) sim.close(); await app.close(); await mock.close(); await broker.close(); },
  };
}

module.exports = { startDemo };

if (require.main === module) {
  const noSim = process.argv.includes('--no-sim');
  startDemo({ simulate: !noSim }).then((d) => {
    console.log('');
    console.log(`  Demo running at ${d.url}`);
    console.log(`  Local broker: mqtt://127.0.0.1:${d.brokerPort} (no TLS, no password)`);
    console.log(noSim
      ? '  No simulated plant: publish yourself, e.g.  python tools/fake_plant.py --local'
      : '  Simulated plant and mock platform: nothing here touches the real lab.');
    console.log('  Accounts (password "demo"): ana@demo.test, bruno@demo.test, carla@demo.test, docente@demo.test');
    console.log(`  Access link: ${d.url}/?token=demo-link-activo`);
    console.log('');
  }).catch((e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port already in use: ${e.message}. Set PORT or DEMO_BROKER_PORT.` : e.message);
    process.exit(1);
  });
}
