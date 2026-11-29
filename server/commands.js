'use strict';
// Turns a request from the browser into an MQTT publish, or refuses it.
// Everything a student can do to the plant is listed in signals.js; anything
// else is rejected here, whatever the browser sends.

const signals = require('./signals');

class CommandError extends Error {
  constructor(code, detail) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

function buildCommand(req, state, { modeTransitions = 'sequential' } = {}) {
  if (!req || typeof req !== 'object') throw new CommandError('bad_request');

  if (req.type === 'mode') {
    const id = req.mode;
    if (!Number.isInteger(id) || !signals.modes.some((m) => m.id === id)) throw new CommandError('bad_mode');
    // The Node-RED dashboard only enabled the button for mode N while the plant
    // was in mode N-1 (STOP was always available). "sequential" keeps that rule.
    if (modeTransitions === 'sequential' && id !== 0) {
      const current = state.mode?.v;
      if (current === undefined) throw new CommandError('mode_unknown');
      if (current !== id - 1) throw new CommandError('mode_out_of_sequence', { current, requested: id });
    }
    return { topic: signals.modeTopic(id), payload: 'true', entry: { kind: 'mode', mode: id } };
  }

  if (req.type === 'param') {
    const spec = Object.prototype.hasOwnProperty.call(signals.parameters, req.key) ? signals.parameters[req.key] : null;
    if (!spec) throw new CommandError('bad_parameter');
    const value = req.value;
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new CommandError('bad_value');
    if (value < spec.min || value > spec.max) throw new CommandError('out_of_range', { min: spec.min, max: spec.max });
    const rounded = Math.round(value * 1e4) / 1e4;
    return { topic: spec.topic, payload: String(rounded), entry: { kind: 'param', key: req.key, value: rounded } };
  }

  throw new CommandError('bad_request');
}

module.exports = { buildCommand, CommandError };
