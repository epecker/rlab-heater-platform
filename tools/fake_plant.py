#!/usr/bin/env python3
"""
Fake heater plant: publishes the same MQTT topics as the Raspberry Pi / PLC,
so the web app can be tested without the real hardware.

It also listens to the command topics the web app publishes (mode buttons and
parameters), applies them to a very simple simulated heater, and publishes
the new values back, exactly as the real plant is expected to.

Install the MQTT library once:
    pip install "paho-mqtt>=2.0"

Examples:
    # Against the demo broker started by:  npm run demo -- --no-sim
    python tools/fake_plant.py --local

    # Against HiveMQ Cloud (credentials from the environment or the arguments)
    python tools/fake_plant.py --host <cluster>.s1.eu.hivemq.cloud --username USER --password PASS

    # A slower heater (time constant of 3 minutes) in a 28 degC room
    python tools/fake_plant.py --local --tau 180 --tamb 28

    # Controllers sampled every 2 s, PWM with 1 % resolution (h = 2/100 s)
    python tools/fake_plant.py --local --ts 2 --substeps 100

Plant model
-----------
The heater is simulated with Newton's law of cooling plus a heat input: the
whole heater is treated as one body at a single uniform temperature T (the
"lumped-capacitance" model). Its energy balance is

    C dT/dt = P(t - L) - (T - Ta) / R

where C is the heat capacity, R the thermal resistance to the surroundings,
Ta the ambient temperature, P the heater power and L a dead time. With
tau = R*C and the input u (0..100 %) in place of P, this becomes the
first-order plus dead time (FOPDT) model used in control engineering:

    tau dT/dt = -(T - Ta) + K u(t - L)        G(s) = K e^(-L s) / (tau s + 1)

    tau  time constant, in seconds (default 60; change it with --tau)
    K    0.6 degC per % of output, so 100 % settles 60 degC above ambient
    L    dead time, 3 s
    Ta   ambient (environment) temperature, in degC (default 22; change it
         with --tamb or its alias --tenv). The simulation starts at T = Ta.

After a step in u, T covers about 63 % of its change in tau seconds and
about 98 % in 4*tau. It is NOT an identified model of the real heater; it
only produces believable curves.

Discretization (Euler method)
-----------------------------
The differential equation is not solved exactly: it is discretized with the
forward (explicit) Euler method and simulated step by step. The derivative
is approximated by a finite difference over the integration step h,

    dT/dt ~ (T[k+1] - T[k]) / h

so each step computes

    T[k+1] = T[k] + h * ( -(T[k] - Ta) + K v[k - d] ) / tau

where v is the power that actually reaches the heater (see below) and
d = L / h is the dead time in steps. The measured temperature adds a small
random term (+/-0.03 degC) like a real sensor's. Euler is accurate only when
h is much smaller than tau (the script warns when h > tau/10), and it
oscillates or diverges once h reaches 2*tau.

Sampling and PWM
----------------
The controllers are discrete, like in the PLC: u is computed once every
sampling time Ts (--ts, 1 s by default) and held until the next sample.
What reaches the heater, v, depends on the mode:

    mode 1        ON-OFF: v = 0 or 100 %, from the relay with hysteresis
    modes 2 and 4 PWM: u is compared with a sawtooth carrier of period Ts
                  that rises from 0 to 100 %; v = 100 % while u > carrier,
                  otherwise 0, so the duty cycle in each period equals u
    modes 3 and 5 dimmer (phase cut): modelled by its average power, v = u

For the PWM to be visible to the model, h must be a fraction of Ts:
h = Ts / N, with N = --substeps (50 by default). N is also the PWM
resolution: the duty cycle moves in steps of 100/N %. Each publication
period, the script advances (--period * --speed) seconds in steps of h.
"""

import argparse
import os
import random
import sys
import time

try:
    import paho.mqtt.client as mqtt
except ImportError:
    sys.exit('This script needs paho-mqtt 2.x:  pip install "paho-mqtt>=2.0"')

# ---------------------------------------------------------------------------
# Topics. Must match server/signals.js in the web app.
# ---------------------------------------------------------------------------

# What the plant PUBLISHES (the web app subscribes to these).
TELEMETRY = {
    "temperature": "plc/sensors/temperature",
    "mode": "plc/control/mode",
    "onoff.lolimit": "plc/control/onoff/lolimit",
    "onoff.hilimit": "plc/control/onoff/hilimit",
    "onoff.ctrlout": "plc/control/onoff/ctrlout",
    "pid.setpoint": "plc/control/pid/setpoint",
    "pid.kp": "plc/control/pid/kp",
    "pid.ti": "plc/control/pid/ti",
    "pid.td": "plc/control/pid/td",
    "pid.ts": "plc/control/pid/ts",
    "pid.analogout": "plc/control/pid/analogout",
    "pid.pwmout": "plc/control/pid/pwmout",
    "ss.setpoint": "plc/control/ss/setpoint",
    "ss.k": "plc/control/ss/k",
    "ss.ki": "plc/control/ss/ki",
    "ss.kaw": "plc/control/ss/kaw",
    "ss.ts": "plc/control/ss/ts",
    "ss.analogout": "plc/control/ss/analogout",
    "ss.pwmout": "plc/control/ss/pwmout",
}

# What the plant LISTENS to (the web app publishes these).
SET_TOPICS = {
    "plc/control/onoff/set/lolimit": "lo",
    "plc/control/onoff/set/hilimit": "hi",
    "plc/control/pid/set/setpoint": "pid_sp",
    "plc/control/pid/set/kp": "kp",
    "plc/control/pid/set/ti": "ti",
    "plc/control/pid/set/td": "td",
    "plc/control/ss/set/setpoint": "ss_sp",
    "plc/control/ss/set/k": "k",
    "plc/control/ss/set/ki": "ki",
    "plc/control/ss/set/kaw": "kaw",
}
MODE_TOPICS = {f"plc/control/enableMode{n}": n for n in range(6)}


PWM_MODES = (2, 4)   # PID (PWM) and state feedback (PWM)


class Plant:
    """A pretend heater with the six control modes of the PLC.

    Three time scales are involved:
      Ts  the controllers' sampling time (pid_ts / ss_ts, 1 s by default):
          u is computed once per Ts and held until the next sample;
      h   the integration step, h = Ts / substeps: the Euler method and the
          PWM comparator both run every h;
      dt  the time the caller advances on each step() call (--period * --speed),
          split into as many h steps as fit.
    """

    def __init__(self, tau=60.0, ambient=22.0, ts=1.0, substeps=50, dead_time=3.0):
        self.mode = 0
        self.ambient = ambient  # Ta, degC
        self.x = ambient        # true heater temperature (the model's state), degC
        self.temp = ambient     # measured temperature = x + sensor noise
        self.tau = tau          # time constant, s
        self.gain = 0.6         # K, degC per % of output
        self.lo, self.hi, self.relay = 40.0, 45.0, 0
        self.pid_sp, self.kp, self.ti, self.td, self.pid_ts = 45.0, 8.0, 30.0, 0.0, ts
        self.ss_sp, self.k, self.ki, self.kaw, self.ss_ts = 45.0, 2.0, 0.3, 1.0, ts
        self.substeps = substeps
        self.integral = 0.0
        self.last_err = 0.0
        self.u = 0.0            # controller output, 0..100 %, held between samples
        self.pwm = 0            # PWM output (0 or 100 %) in the PWM modes
        self.t = 0.0            # simulated time, s
        self.phase = None       # h steps since the last controller sample (None = sample now)
        self.h = ts / substeps
        self.delay = [0.0] * max(1, round(dead_time / self.h))  # dead time L, in h steps

    def set_mode(self, n):
        # Same rule as the dashboard: mode N is reachable only from N-1; STOP always.
        if n == 0 or n == self.mode + 1:
            self.mode = n
            self.integral = 0.0
            self.last_err = 0.0
            self.phase = None  # start a fresh sampling period (and PWM period) now
            return True
        return False

    def sampling_time(self):
        return self.ss_ts if self.mode in (4, 5) else self.pid_ts

    def measure(self):
        self.temp = self.x + random.uniform(-0.03, 0.03)
        return self.temp

    def control(self, ts):
        """Run the active controller once (every Ts) and return u in 0..100 %."""
        y = self.measure()
        u = 0.0
        if self.mode in (2, 3):
            e = self.pid_sp - y
            d = (e - self.last_err) / ts
            self.last_err = e
            raw = self.kp * (e + (self.integral / self.ti if self.ti > 0 else 0.0) + self.td * d)
            u = min(100.0, max(0.0, raw))
            if u == raw:
                self.integral += e * ts  # integrate only when not saturated
        elif self.mode in (4, 5):
            e = self.ss_sp - y
            raw = -self.k * (y - self.ambient) + self.ki * self.integral + self.k * (self.ss_sp - self.ambient)
            u = min(100.0, max(0.0, raw))
            self.integral += (e + self.kaw * (u - raw)) * ts
        return u

    def step(self, dt):
        """Advance the simulation by dt seconds, in integration steps of h."""
        for _ in range(max(1, round(dt / self.h))):
            self.substep()
        self.measure()

    def substep(self):
        h = self.h
        ts = self.sampling_time()
        n = max(1, round(ts / h))  # h steps per sampling period (counted in integers to avoid drift)
        # 1) controller: a new sample every Ts; u is held (zero-order hold) in between
        if self.phase is None or self.phase >= n:
            self.phase = 0
            self.u = self.control(ts)
        # 2) actuator: what actually reaches the heater
        if self.mode == 1:
            # ON-OFF with hysteresis, evaluated continuously like the PLC's comparator
            if self.x < self.lo:
                self.relay = 1
            elif self.x > self.hi:
                self.relay = 0
            self.u = 100.0 * self.relay
            applied = self.u
        elif self.mode in PWM_MODES:
            # PWM: compare u with a sawtooth carrier of period Ts going 0 -> 100;
            # the output is fully on while u is above the carrier, so the duty
            # cycle over one period equals u (in steps of 100 / substeps %).
            carrier = 100.0 * self.phase / n
            self.pwm = 100 if self.u > carrier else 0
            applied = self.pwm
        else:
            # modes 3 and 5 (dimmer): the phase-cut power is modelled by its average, u
            applied = self.u
        if self.mode != 1:
            self.relay = 0
        if self.mode not in PWM_MODES:
            self.pwm = 0
        # 3) dead time L
        self.delay.append(applied)
        applied = self.delay.pop(0)
        # 4) plant: forward-Euler step (see "Discretization" above) of tau dT/dt = -(T - Ta) + K u(t - L)
        self.x += h * (-(self.x - self.ambient) + self.gain * applied) / self.tau
        self.t += h
        self.phase += 1

    def values(self):
        m = self.mode
        return {
            "temperature": round(self.temp, 2),
            "mode": m,
            "onoff.lolimit": self.lo, "onoff.hilimit": self.hi, "onoff.ctrlout": self.relay,
            "pid.setpoint": self.pid_sp, "pid.kp": self.kp, "pid.ti": self.ti, "pid.td": self.td, "pid.ts": self.pid_ts,
            "pid.pwmout": round(self.u, 1) if m == 2 else 0, "pid.analogout": round(self.u, 1) if m == 3 else 0,
            "ss.setpoint": self.ss_sp, "ss.k": self.k, "ss.ki": self.ki, "ss.kaw": self.kaw, "ss.ts": self.ss_ts,
            "ss.pwmout": round(self.u, 1) if m == 4 else 0, "ss.analogout": round(self.u, 1) if m == 5 else 0,
        }


def main():
    ap = argparse.ArgumentParser(description="Publish fake heater-plant data over MQTT.")
    ap.add_argument("--host", default=os.environ.get("MQTT_HOST", ""), help="broker host name")
    ap.add_argument("--port", type=int, default=None, help="broker port (default 8883 with TLS, 1883 without)")
    ap.add_argument("--username", default=os.environ.get("MQTT_USERNAME", ""))
    ap.add_argument("--password", default=os.environ.get("MQTT_PASSWORD", ""))
    ap.add_argument("--no-tls", action="store_true", help="plain MQTT, for a local broker")
    ap.add_argument("--local", action="store_true", help="shortcut for --host 127.0.0.1 --port 1883 --no-tls")
    ap.add_argument("--period", type=float, default=1.0, help="seconds between publications (default 1)")
    ap.add_argument("--speed", type=float, default=1.0, help="simulated seconds per real second (default 1)")
    ap.add_argument("--tau", type=float, default=60.0, help="plant time constant in seconds (default 60)")
    ap.add_argument("--ts", type=float, default=1.0, help="controllers' sampling time and PWM period in seconds (default 1)")
    ap.add_argument("--substeps", type=int, default=50,
                    help="integration steps per sampling time; also the PWM resolution (default 50 = 2 %%)")
    ap.add_argument("--tamb", "--tenv", dest="tamb", type=float, default=22.0,
                    help="ambient (environment) temperature in degC (default 22)")
    ap.add_argument("--duration", type=float, default=0, help="stop after this many seconds (0 = run until Ctrl+C)")
    args = ap.parse_args()

    if args.local:
        args.host, args.no_tls = "127.0.0.1", True
        args.port = args.port or 1883
    if not args.host:
        ap.error("give --host, set MQTT_HOST, or use --local")
    port = args.port or (1883 if args.no_tls else 8883)
    if args.tau <= 0:
        ap.error("--tau must be greater than 0")
    if args.ts <= 0:
        ap.error("--ts must be greater than 0")
    if args.substeps < 1:
        ap.error("--substeps must be at least 1")
    h = args.ts / args.substeps
    if h > args.tau / 10:
        # Forward Euler is only accurate when the step is small compared to tau
        # (and it oscillates or diverges when the step reaches 2*tau).
        print(f"Warning: the integration step h = Ts/substeps = {h:g} s is large for tau = {args.tau:g} s; "
              "use more --substeps, a smaller --ts, or a larger --tau.")

    plant = Plant(tau=args.tau, ambient=args.tamb, ts=args.ts, substeps=args.substeps)
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"fake-plant-{random.randint(0, 999999)}")
    if args.username:
        client.username_pw_set(args.username, args.password)
    if not args.no_tls:
        client.tls_set()  # uses the system's trusted certificates (fine for HiveMQ Cloud)

    def on_connect(client, userdata, flags, reason_code, properties):
        if reason_code.is_failure:
            print(f"Broker refused the connection: {reason_code}")
            return
        print(f"Connected to {args.host}:{port}. Publishing every {args.period} s; tau = {args.tau:g} s; Ts = {args.ts:g} s; Tamb = {args.tamb:g} °C; Ctrl+C to stop.")
        client.subscribe([(t, 1) for t in list(SET_TOPICS) + list(MODE_TOPICS)])

    def on_message(client, userdata, msg):
        text = msg.payload.decode("utf-8", "replace").strip()
        if msg.topic in MODE_TOPICS:
            if text.lower() == "true":
                n = MODE_TOPICS[msg.topic]
                ok = plant.set_mode(n)
                print(f"<- {msg.topic} = {text}  ({'mode is now ' + str(n) if ok else 'ignored: not the next mode'})")
        elif msg.topic in SET_TOPICS:
            try:
                setattr(plant, SET_TOPICS[msg.topic], float(text))
                print(f"<- {msg.topic} = {text}")
            except ValueError:
                print(f"<- {msg.topic} = {text!r}  (ignored: not a number)")
        publish_all()  # echo the new values right away, like the PLC

    def publish_all():
        for key, value in plant.values().items():
            client.publish(TELEMETRY[key], str(value), qos=0)

    client.on_connect = on_connect
    client.on_message = on_message
    client.connect(args.host, port, keepalive=60)
    client.loop_start()

    started = time.monotonic()
    try:
        while not args.duration or time.monotonic() - started < args.duration:
            time.sleep(args.period)
            plant.step(args.period * args.speed)
            if client.is_connected():
                publish_all()
                print(f"-> temperature {plant.temp:6.2f} °C   mode {plant.mode}   output {plant.u:5.1f}", end="\r")
    except KeyboardInterrupt:
        pass
    finally:
        print()
        client.loop_stop()
        client.disconnect()


if __name__ == "__main__":
    main()
