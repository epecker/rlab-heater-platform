# RLAB Heater Plant: web application

Web interface for the FIUBA remote heater-plant lab. It replaces the Node-RED
dashboard (`MQTT RLAB ADVANCED` tab) and adds the access flow required by the
Laboratorios Remotos platform (API 1.0.19): students operate the plant only
during their own shift, and their attendance is recorded on the platform.

It needs Node.js 18 or newer and **no installed packages**: there is no
`npm install` step.

```
browser  <--HTTPS-->  this app  <--MQTT/TLS-->  HiveMQ  <-->  Raspberry Pi  <-->  PLC
                         |
                         +--HTTPS-->  Laboratorios Remotos API
```

The browser never talks to the broker or to the platform. This app holds the
MQTT credentials and the service-account password, checks the shift, and only
then relays data and commands.

## Try it without the real lab

```
npm run demo
```

Open http://127.0.0.1:3000. The demo runs a simulated plant, a local test
broker and a mock of the platform API, with ready-made accounts on the sign-in
screen. Nothing in the demo touches the real plant or the real platform, and
the simulated physics is not a model of your heater.

## Set it up for the real lab

1. Copy `.env.example` to `.env`.
2. **Broker.** Fill in `MQTT_USERNAME` and `MQTT_PASSWORD` (the Node-RED export
   does not contain them; they are in Node-RED's credentials file or in the
   HiveMQ Cloud console). Then run:

   ```
   npm run mqtt:check
   ```

   It connects, subscribes to the plant topics, prints what arrives for 15
   seconds and publishes nothing. Do this first: see "What has not been
   verified" below.
3. **Platform.** Set `SERVICE_EMAIL` and `SERVICE_PASSWORD` to a teacher or
   admin account of the academic unit, then run:

   ```
   npm run platform:list
   ```

   It prints the experiences that account can see with their `LAB_ID` and
   `EXPERIENCE_ID`. Put the right ones in `.env`. The app refuses to start
   without `LAB_ID`, because otherwise a shift in any other lab would open
   this plant.
4. Set `VIDEO_URL`, `STAFF_EMAILS`, `CONTACT_NAME`, `CONTACT_EMAIL` as needed.
5. Start it:

   ```
   npm start
   ```

6. In the platform, set the experience's URL to the public address of this app.
   Access links then arrive as `https://your-address/?token=XXX`.

### Deploy on Render

Render builds the app from your GitHub repository and redeploys it on every push.

1. In the Render service, open **Environment** and set:

   | Variable | Value |
   |---|---|
   | `MQTT_URL` | `mqtts://<cluster>.s1.eu.hivemq.cloud:8883` |
   | `MQTT_USERNAME`, `MQTT_PASSWORD` | your HiveMQ credentials |
   | `PLATFORM_API_URL` | `https://laboratorios-remotos-test.fi.uba.ar/api/v1` |
   | `PLATFORM_LOGIN_URL` | the platform's sign-in page (shown as a link) |
   | `LAB_ID` | from `npm run platform:list` (required) |
   | `EXPERIENCE_ID` | optional, to accept only one experience |
   | `SERVICE_EMAIL`, `SERVICE_PASSWORD` | teacher or admin account, for attendance |
   | `STAFF_EMAILS` | your own email, to enter without a shift |
   | `TRUST_PROXY` | `true` |

   Do not set `PORT`: Render sets it. Set these **before** pushing this
   version: without `LAB_ID` and `PLATFORM_API_URL` the app refuses to start.
2. Build command `npm install`, start command `npm start`, health check path
   `/api/health`.
3. Push to GitHub. Render redeploys by itself.
4. In the platform, set the experience's URL to `https://<service>.onrender.com`.

Run one instance only. Sessions live in memory, so a restart (including the
free plan waking up after 15 minutes without visitors) signs everyone out:
they sign in again, or reopen their access link. While a lab page is open it
sends a small request every 4 minutes, which keeps the free service awake.

## How access works

| Step in the integration document (section 9) | What the app does |
|---|---|
| 15. Detect the type of access | `?token=XXX` in the URL means an experience link; otherwise the sign-in form. The token is removed from the address bar once read. |
| 16. Identify the user | Regular: `POST /auth/login` (uses `user_info`, falls back to `GET /users/me`). Link: `GET /experiences/shift/info`; a `403` is shown as "link not open yet". |
| 17. Resolve the active shift | Regular: `GET /shifts?lab_id=…&student_shifts=true`, then picks the shift that is `Accepted` and running now in `LAB_TIMEZONE`. Link: the shift comes in the same response. A link for another lab is refused. |
| 18. Check the lab responds | The header and a banner show whether the broker link is up and the plant is sending data. Controls are disabled while the broker is unreachable. |
| 19. Leave a record | `PATCH /assignments/{assignment_id}` with `shift_attendance: true`, using the service account, once the student is in and the plant is online. Marked once per shift, retried up to five times. |
| 20. Expired tokens | Regular: one `POST /auth/refresh_token`, then back to sign-in. Service account: one new login and retry. Links: re-checked with the API every minute. |

Other rules:

- People with no active shift see their upcoming shifts for this lab and a
  page that unlocks by itself when the shift starts.
- When the shift ends the controls are disabled and the live data stops, but
  the charts stay on screen and can still be downloaded.
- Addresses in `STAFF_EMAILS` can operate at any time with their normal
  platform account. No attendance is recorded for them.
- Platform tokens stay on the server. The browser holds an opaque session id
  in `sessionStorage` and sends it in the `Authorization` header (no cookies,
  so it also works when the platform shows the app inside a frame).
- Everyone assigned to the same shift can send commands. The "latest commands"
  list shows who sent what.

## MQTT topics

The app subscribes to these (the plant, or `tools/fake_plant.py`, publishes
them as plain numbers; `true`/`false` and `{"value": x}` are also accepted):

`plc/sensors/temperature`, `plc/control/mode`,
`plc/control/onoff/lolimit`, `…/hilimit`, `…/ctrlout`,
`plc/control/pid/setpoint`, `…/kp`, `…/ti`, `…/td`, `…/ts`, `…/pwmout`, `…/analogout`,
`plc/control/ss/setpoint`, `…/k`, `…/ki`, `…/kaw`, `…/ts`, `…/pwmout`, `…/analogout`.

It publishes `true` on `plc/control/enableMode0` … `enableMode5`, and numbers on
`plc/control/onoff/set/lolimit`, `…/set/hilimit`, `plc/control/pid/set/setpoint`,
`…/set/kp`, `…/set/ti`, `…/set/td`, `plc/control/ss/set/setpoint`, `…/set/k`,
`…/set/ki`, `…/set/kaw`. A change is shown as confirmed when the plant
publishes the value back on the topic without `set/`.

The page reports "No data from the plant" when neither temperature nor mode
arrives for 30 seconds.

### Simulated plant in Python

`tools/fake_plant.py` publishes all of the above from a simple simulated heater
and obeys the page's commands (`pip install "paho-mqtt>=2.0"`):

```
python tools/fake_plant.py --host <cluster>.s1.eu.hivemq.cloud --username U --password P
python tools/fake_plant.py --local     # against: npm run demo -- --no-sim
```

## What changed from the Node-RED dashboard

| Node-RED | Web app |
|---|---|
| Mode buttons, each enabled only from the previous mode | The mode sequence at the top. Same rule by default (`MODE_TRANSITIONS=sequential`); set `free` to allow any jump. The rule is enforced on the server too. |
| "Setup (to PLC)", "Displayed Data (from PLC)" and the Gains tabs | One parameter list. Each field shows the value on the plant, and a change is marked as confirmed only when the plant publishes it back. |
| Four stacked charts | Temperature chart (with the references of the active mode) and one control-output chart with a tab per controller. Time window of 2, 10 or 30 minutes. |
| `join` + `csv` nodes (not wired to a file) | "Download data (CSV)": one row per temperature sample, other columns carry the last value received. |
| Live video frame | Same frame, from `VIDEO_URL`, only shown to people with access. |

Topics and limits are unchanged and live in one file, `server/signals.js`.
Commands publish with QoS 1, the mode topics with the text `true` and the
parameters as plain numbers, as Node-RED did.

Two behaviours you may want to change:

- `AUTO_STOP_ON_SHIFT_END` is `false`, as with Node-RED: the plant stays in
  whatever mode the last student left it. Set it to `true` to send STOP when a
  shift ends and nobody else is operating.
- A command the broker does not acknowledge is reported as failed and is not
  re-sent later, so a setpoint never arrives minutes late.

## What has not been verified

This was built and tested without access to your broker, your PLC or the
platform, so check these before students use it:

- **HiveMQ Cloud.** The built-in MQTT client was tested against a local test
  broker (including TLS with a test certificate), not against HiveMQ. Run
  `npm run mqtt:check`. If it misbehaves, `npm install mqtt` and set
  `MQTT_CLIENT=mqttjs` to use the standard library instead; that adapter is
  written but has not been run.
- **Platform API.** The access flow was tested against a mock written from the
  integration document, not against `laboratorios-remotos-test.fi.uba.ar`.
  Field names and filters in the real responses may differ in details. Try, in
  the test environment: a student inside a shift, one outside, an access link,
  and check that attendance appears.
- **Payloads from the PLC.** Values are read as numbers; `true`/`false` are
  read as 1/0. If a topic sends anything else it is ignored.
- **Units of the control outputs** are not stated in the flow, so they are
  shown without a unit.
- **Shift times** are assumed to be local time in `LAB_TIMEZONE`.

## Commands

| Command | What it does |
|---|---|
| `npm start` | Runs the app with the settings in `.env` |
| `npm run demo` | Runs it with a simulated plant and a mock platform |
| `npm run demo -- --no-sim` | Same, without the simulated plant: publish from your own script to mqtt://127.0.0.1:1883 |
| `npm test` | Unit and end-to-end tests (no network needed) |
| `npm run mqtt:check` | Connects to the real broker and lists incoming messages; read-only |
| `npm run platform:list` | Lists experiences with their lab and experience ids; read-only |

## Files

```
server/index.js      entry point
server/config.js     settings from .env
server/app.js        HTTP routes, live stream, static files
server/access.js     who the user is and whether their shift is active
server/platform.js   Laboratorios Remotos API client and service account
server/bridge.js     MQTT connection, latest values, history
server/commands.js   validation of everything a student can send
server/signals.js    topics, ranges and mode names
server/mqtt-lite.js  built-in MQTT 3.1.1 client (mqtt-codec.js: packets)
public/              the page: index.html, styles.css, app.js, chart.js, i18n.js
tools/               demo, simulated plant, mock platform, test broker, checks
test/                tests
```

The interface is in Spanish and English; texts are in `public/i18n.js`.

## Despliegue en FIUBA (SSTIC)

Esta sección resume lo que pide el documento *Requisitos para desplegar un
sistema nuevo en la infraestructura FIUBA* (v1.0, 4/11/2026).

### Tecnologías

| Componente | Tecnología |
|---|---|
| Backend y frontend | Node.js 24 LTS, un único servicio. Sin dependencias npm: solo módulos nativos de Node. |
| Frontend | HTML, CSS y JavaScript sin framework ni paso de build; lo sirve el mismo backend. Usa URLs relativas (`/api/...`), así que la misma imagen sirve para test y producción. |
| Comunicación con la planta | MQTT 3.1.1 sobre TLS (cliente propio en `server/mqtt-lite.js`). |
| Autenticación | API de la plataforma Laboratorios Remotos (PLAT-LR). |
| Base de datos | Ninguna. |

### Requisitos de recursos

- CPU: mínima (menos de 0,1 núcleo en uso normal).
- RAM: unos 60 MB en uso; alcanza con un límite de 256 MB.
- Disco: ninguno además de la imagen. No usa volúmenes.
- Puertos: un único puerto HTTP interno, **3000**, sin TLS (lo termina Traefik).
- Salida a internet: el contenedor necesita conectarse a:
  - el broker MQTT (HiveMQ Cloud), puerto **8883/TCP** (MQTT sobre TLS);
  - la API de PLAT-LR por HTTPS (`laboratorios-remotos-test.fi.uba.ar` o `plataformalabrem.fi.uba.ar`).

### Imagen

```
docker build -t rlab-heater:1.0.0 .
```

- Imagen oficial con versión fija (`node:24.22.1-alpine`); se puede subir el número de parche.
- Una sola etapa: no hay `npm install` ni compilación, así que no quedan herramientas de build.
- Corre con el usuario sin privilegios `node`.
- Copia solo `package.json`, `server/` y `public/`; `.dockerignore` deja afuera `.env`, `.git`, tests y herramientas.
- Ningún valor de entorno queda dentro de la imagen.
- Escucha `SIGTERM` y se detiene ordenadamente.

### Variables de entorno y secretos

Toda la configuración va por variables de entorno. `.env.example` las lista
todas, comentadas; las marcadas **[REQUIRED]** son obligatorias y la
aplicación no arranca sin ellas (el log dice cuál falta).

Secretos (**nunca** en el repositorio ni en la imagen):

| Variable | Qué es |
|---|---|
| `MQTT_USERNAME`, `MQTT_PASSWORD` | Credenciales del broker MQTT. |
| `SERVICE_EMAIL`, `SERVICE_PASSWORD` | Cuenta de servicio de PLAT-LR (docente o admin de la unidad académica), usada solo para registrar asistencia. |

Cada secreto puede pasarse como variable o como archivo (Docker secrets):
si se define `<NOMBRE>_FILE`, la aplicación lee el valor de ese archivo. Por
ejemplo, `MQTT_PASSWORD_FILE=/run/secrets/mqtt_password`. Si están las dos,
gana la variable.

Valores que cambian entre test y producción:

| Variable | Test | Producción |
|---|---|---|
| `PLATFORM_API_URL` | `https://laboratorios-remotos-test.fi.uba.ar/api/v1` | `https://plataformalabrem.fi.uba.ar/api/v1` |
| `PLATFORM_LOGIN_URL` | `https://laboratorios-remotos-test.fi.uba.ar/login` | `https://plataformalabrem.fi.uba.ar/login` |
| `LAB_ID`, `EXPERIENCE_ID` | ids de test | ids de producción |
| `SERVICE_EMAIL`, `SERVICE_PASSWORD` | cuenta de test | cuenta de producción |

Detrás de Traefik debe quedar `TRUST_PROXY=true` (es el valor del ejemplo).

### Indicaciones para el compose / stack

- **Una sola réplica** (`deploy.replicas: 1`). La aplicación no es stateless:
  las sesiones están en memoria y mantiene una única conexión MQTT con la
  planta. Con dos réplicas, un estudiante podría caer en una que no tiene su
  sesión, y habría dos clientes enviando comandos a la misma planta. Si el
  contenedor se reinicia, los usuarios conectados solo tienen que volver a
  entrar por el enlace de la plataforma.
- Sin volúmenes, sin base de datos y sin servicios auxiliares (cron, colas, workers).
- Healthcheck: ya está en el `Dockerfile` (`GET /api/health`).
- La aplicación se muestra dentro de un iframe de PLAT-LR. Los dominios permitidos
  se controlan con `FRAME_ANCESTORS`; Traefik no debería agregar un
  `X-Frame-Options` que lo impida.

### Lo que no aplica

- **Base de datos:** no usa. Todo el estado (sesiones, historial de 30 minutos
  para los gráficos) está en memoria y se pierde al reiniciar, sin consecuencias.
- **Correo:** no envía correos.
- **Archivos:** no guarda archivos. La exportación CSV se genera en el navegador.
- **Tareas programadas y colas:** no hay.

### Autenticación y roles

No usa Google SSO: los estudiantes entran con su cuenta de **Laboratorios
Remotos (PLAT-LR)**, la plataforma de FIUBA que asigna los turnos. Así la
aplicación sabe a quién le corresponde cada turno. La aplicación no tiene
login propio y no guarda contraseñas: las credenciales se envían a la API de
PLAT-LR y solo se conserva en memoria el token de la sesión.

| Rol | Quién | Qué puede hacer |
|---|---|---|
| Estudiante | Usuario de PLAT-LR con turno asignado en este laboratorio (`LAB_ID`) | Operar la planta solo durante su turno. |
| Staff | Emails listados en `STAFF_EMAILS` | Operar la planta en cualquier momento, sin turno. |

No hay un "primer administrador": el staff se define con `STAFF_EMAILS`. Todos
los permisos se verifican en el backend en cada petición. Hay límites de
intentos de login y de comandos por sesión.

### Arquitectura

```
navegador  --HTTPS-->  Traefik  --HTTP:3000-->  rlab-heater  --MQTT/TLS:8883-->  HiveMQ Cloud  <-->  Raspberry Pi  <-->  PLC
                                                     |
                                                     +--HTTPS-->  API de PLAT-LR
```

El navegador nunca se conecta al broker ni a PLAT-LR: el backend tiene las
credenciales, verifica el turno y recién entonces reenvía datos y comandos.
Los datos llegan al navegador por Server-Sent Events (`/api/stream`).

### Operación

- **Salud:** `GET /api/health` responde 200 mientras el servidor web funciona,
  con un JSON como `{"ok":true,"broker":true,"plant":true,"sessions":1}`.
  `broker` indica si hay conexión MQTT y `plant` si la planta está enviando
  datos. Que `plant` sea `false` no es una falla del servicio: puede ser que la
  planta esté apagada.
- **Logs:** a stdout/stderr (`docker service logs <servicio>`). Registran el
  arranque, la conexión MQTT, el registro de asistencia, el fin de cada turno y
  cada comando enviado a la planta con el email de quien lo envió.
- **Respaldo y restauración:** no hay datos que respaldar. Restaurar es volver
  a desplegar la imagen con las mismas variables.

### Servicios externos y costos

| Servicio | Para qué se usa | ¿Tiene costo? | Plan o límite gratuito | Alternativa gratuita |
|---|---|---|---|---|
| HiveMQ Cloud | Broker MQTT entre la planta y la aplicación | No, en el plan gratuito | Plan gratuito (Serverless), con límites de conexiones y de tráfico mensual; el uso de este laboratorio está muy por debajo | Un broker propio (por ejemplo Mosquitto) en la infraestructura de FIUBA |
| YouTube | Transmisión en vivo de la cámara, embebida en la página | No | Gratuito | Servidor de video propio (por ejemplo go2rtc o MediaMTX) |
| API de PLAT-LR | Login, turnos y asistencia | No (es de FIUBA) | — | — |

Las páginas no cargan nada de CDNs ni servicios de analítica: todo el código
del frontend se sirve desde la propia aplicación.

### Datos personales (Ley 25.326)

- **Qué datos:** nombre y email de cada usuario, y los datos de su turno,
  obtenidos de PLAT-LR al iniciar sesión. No se piden datos sensibles (DNI,
  salud, etc.).
- **Para qué:** verificar que el usuario tiene el turno en curso y registrar su
  asistencia en PLAT-LR.
- **Dónde quedan:** solo en memoria mientras dura la sesión; no hay base de
  datos. Además, los logs guardan el email de quien envía cada comando, como
  registro de auditoría; el plazo de conservación es el que SSTIC use para los
  logs.
- **Terceros:** la asistencia se registra en PLAT-LR (FIUBA). No se envían
  datos personales al broker MQTT ni a YouTube.

### Mantenimiento y versiones

- Responsable: _completar (nombre, email, canal de contacto)_.
- Tests: `npm test` (unitarios y de punta a punta, sin servicios externos).
- Versiones: cada entrega lleva un tag `vX.Y.Z` en Git, igual a `version` en
  `package.json`, y la imagen se etiqueta con el mismo número.
