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

The physics is a first-order lag with a short dead time. It is NOT a model of
the real heater; it only produces believable curves.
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


class Plant:
    """A pretend heater with the six control modes of the PLC."""

    def __init__(self):
        self.mode = 0
        self.temp = 24.0
        self.ambient = 22.0
        self.lo, self.hi, self.relay = 40.0, 45.0, 0
        self.pid_sp, self.kp, self.ti, self.td, self.pid_ts = 45.0, 8.0, 30.0, 0.0, 1
        self.ss_sp, self.k, self.ki, self.kaw, self.ss_ts = 45.0, 2.0, 0.3, 1.0, 1
        self.integral = 0.0
        self.last_err = 0.0
        self.u = 0.0
        self.delay = [0.0, 0.0, 0.0]  # dead time, in steps

    def set_mode(self, n):
        # Same rule as the dashboard: mode N is reachable only from N-1; STOP always.
        if n == 0 or n == self.mode + 1:
            self.mode = n
            self.integral = 0.0
            self.last_err = 0.0
            return True
        return False

    def step(self, dt):
        u = 0.0
        if self.mode == 1:
            if self.temp < self.lo:
                self.relay = 1
            elif self.temp > self.hi:
                self.relay = 0
            u = 100.0 * self.relay
        elif self.mode in (2, 3):
            e = self.pid_sp - self.temp
            d = (e - self.last_err) / dt
            self.last_err = e
            raw = self.kp * (e + (self.integral / self.ti if self.ti > 0 else 0.0) + self.td * d)
            u = min(100.0, max(0.0, raw))
            if u == raw:
                self.integral += e * dt  # integrate only when not saturated
        elif self.mode in (4, 5):
            e = self.ss_sp - self.temp
            raw = -self.k * (self.temp - self.ambient) + self.ki * self.integral + self.k * (self.ss_sp - self.ambient)
            u = min(100.0, max(0.0, raw))
            self.integral += (e + self.kaw * (u - raw)) * dt
        if self.mode != 1:
            self.relay = 0
        self.u = u
        self.delay.append(u)
        applied = self.delay.pop(0)
        self.temp += ((-(self.temp - self.ambient) + 0.6 * applied) / 60.0) * dt + random.uniform(-0.03, 0.03)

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
    ap.add_argument("--duration", type=float, default=0, help="stop after this many seconds (0 = run until Ctrl+C)")
    args = ap.parse_args()

    if args.local:
        args.host, args.no_tls = "127.0.0.1", True
        args.port = args.port or 1883
    if not args.host:
        ap.error("give --host, set MQTT_HOST, or use --local")
    port = args.port or (1883 if args.no_tls else 8883)

    plant = Plant()
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"fake-plant-{random.randint(0, 999999)}")
    if args.username:
        client.username_pw_set(args.username, args.password)
    if not args.no_tls:
        client.tls_set()  # uses the system's trusted certificates (fine for HiveMQ Cloud)

    def on_connect(client, userdata, flags, reason_code, properties):
        if reason_code.is_failure:
            print(f"Broker refused the connection: {reason_code}")
            return
        print(f"Connected to {args.host}:{port}. Publishing every {args.period} s; Ctrl+C to stop.")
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
