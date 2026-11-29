'use strict';
// The one place that maps the plant's MQTT topics to the names used by the app.
// Taken from the "MQTT RLAB ADVANCED" tab of the Node-RED flow. If a topic or a
// range changes in the PLC / Raspberry Pi, change it here and nowhere else.

// Topics the plant publishes (the app subscribes to these).
const telemetry = {
  temperature: 'plc/sensors/temperature',
  mode: 'plc/control/mode',

  'onoff.lolimit': 'plc/control/onoff/lolimit',
  'onoff.hilimit': 'plc/control/onoff/hilimit',
  'onoff.ctrlout': 'plc/control/onoff/ctrlout',

  'pid.setpoint': 'plc/control/pid/setpoint',
  'pid.kp': 'plc/control/pid/kp',
  'pid.ti': 'plc/control/pid/ti',
  'pid.td': 'plc/control/pid/td',
  'pid.ts': 'plc/control/pid/ts',
  'pid.analogout': 'plc/control/pid/analogout',
  'pid.pwmout': 'plc/control/pid/pwmout',

  'ss.setpoint': 'plc/control/ss/setpoint',
  'ss.k': 'plc/control/ss/k',
  'ss.ki': 'plc/control/ss/ki',
  'ss.kaw': 'plc/control/ss/kaw',
  'ss.ts': 'plc/control/ss/ts',
  'ss.analogout': 'plc/control/ss/analogout',
  'ss.pwmout': 'plc/control/ss/pwmout',
};

// Parameters a student may write, with the same limits the Node-RED numeric
// inputs had. `step` is only a hint for the input field.
const parameters = {
  'onoff.lolimit': { topic: 'plc/control/onoff/set/lolimit', min: 0, max: 100, step: 1 },
  'onoff.hilimit': { topic: 'plc/control/onoff/set/hilimit', min: 0, max: 100, step: 1 },

  'pid.setpoint': { topic: 'plc/control/pid/set/setpoint', min: 0, max: 100, step: 0.1 },
  'pid.kp': { topic: 'plc/control/pid/set/kp', min: -100, max: 100, step: 0.1 },
  'pid.ti': { topic: 'plc/control/pid/set/ti', min: -100, max: 100, step: 0.1 },
  'pid.td': { topic: 'plc/control/pid/set/td', min: -100, max: 100, step: 0.1 },

  'ss.setpoint': { topic: 'plc/control/ss/set/setpoint', min: 0, max: 100, step: 0.1 },
  'ss.k': { topic: 'plc/control/ss/set/k', min: -100, max: 100, step: 0.1 },
  'ss.ki': { topic: 'plc/control/ss/set/ki', min: -100, max: 100, step: 0.1 },
  'ss.kaw': { topic: 'plc/control/ss/set/kaw', min: -100, max: 100, step: 0.1 },
};

// Control modes. Selecting mode N publishes "true" to plc/control/enableModeN.
const modes = [
  { id: 0, name: 'STOP' },
  { id: 1, name: 'ON-OFF' },
  { id: 2, name: 'PID (PWM)' },
  { id: 3, name: 'PID (Dimmer)' },
  { id: 4, name: 'State feedback (PWM)' },
  { id: 5, name: 'State feedback (Dimmer)' },
];
const modeTopic = (id) => `plc/control/enableMode${id}`;

// Signals that change continuously: every sample is kept for the charts and
// the CSV export. All other signals (mode, limits, setpoints, gains) are kept
// only when their value changes, which is all a step-shaped signal needs.
const measured = ['temperature', 'onoff.ctrlout', 'pid.analogout', 'pid.pwmout', 'ss.analogout', 'ss.pwmout'];

// A fresh sample on any of these means the plant is alive.
const heartbeat = ['temperature', 'mode'];

module.exports = { telemetry, parameters, modes, modeTopic, measured, heartbeat };
