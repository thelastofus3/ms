#!/usr/bin/env bash
# Runs MasterProject on the LHC server without Docker: web (nginx), room-api (Java), PostgreSQL, MinIO,
# avatar-photos (FastAPI). Everything lives on the data disk; services listen on 127.0.0.1 only.
#
#   bash deploy/lhc/lhc.sh setup     one-time: Miniforge env, MinIO, secrets, PostgreSQL cluster
#   bash deploy/lhc/lhc.sh build     npm build of apps/web + Maven package of services/space-api
#   bash deploy/lhc/lhc.sh start | stop | restart | status
#   bash deploy/lhc/lhc.sh logs <postgres|minio|room-api|avatar-photos|nginx>
#   bash deploy/lhc/lhc.sh update    git pull + build + restart
#   bash deploy/lhc/lhc.sh gpu-setup one-time: env + model weights of the reconstruction/avatar workers (GPU batch jobs)
#   bash deploy/lhc/lhc.sh localizer-setup  only the camera-alignment weights (ALIKED + LightGlue) into the models dir
#   bash deploy/lhc/lhc.sh localizer-probe <room job id> <frame.jpg> [--repeat 2] [--methods ...]  time + peak RSS of a processor alignment
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SELF="$REPO/deploy/lhc/lhc.sh"
DATA="${LHC_DATA:-/srv/lhc-student-data/student2}"
RUN="$DATA/ms-run"
CONDA="$DATA/miniforge3"
ENV_PREFIX="$CONDA/envs/ms"
ENVFILE="$RUN/ms.env"
JAR="$REPO/services/space-api/target/space-api-0.1.0.jar"
DIST="$REPO/apps/web/dist"
MINIO_VERSION="2025.10.15.17.29.55"   # same MinIO release compose builds (RELEASE.2025-10-15T17-29-55Z)
# The graphics card is visible only to batch jobs (no network, data disk only, 8 h, 12 GB RAM, 6 CPUs). The workers here only
# download, keep leases and upload (this tenant: 1 CPU, 2 GB, 128 tasks with the site); a room attempt or an avatar stage runs
# in a job (room_worker/gpu_batch.py, remote.py, batch_job.py). Their tools live in their own env.
GPU_ENV="$CONDA/envs/room-gpu"
GPU_DIR="$DATA/gpu"
GPU_STATE="/state/$(basename "$DATA")"
# Camera alignment needs several CPUs and GBs, this tenant has 1 CPU and 2 GB beside the web site: room-localizer here is only the
# dispatcher (room_worker/localize_dispatch.py), the matching runs in a GPU batch job (localize_job.py). GPU_LOCALIZER=no turns it off.
# When the card is busy (other tenants hold its memory) the same job runs here on the processor: nice 19, one thread, ~0.8 GB peak, up to
# ROOM_LOCALIZER_CPU_TIMEOUT_S (1200 s); it refuses (SERVER_BUSY) below ROOM_LOCALIZER_CPU_MIN_FREE_MB (900) of free tenant memory.
# ROOM_LOCALIZER_DEVICE in ms.env: auto (default), gpu (never the processor) or cpu (never the card).
GPU_WORKERS="room-worker room-progress avatar-worker room-localizer"
LOCALIZER_WEIGHTS="aliked-n16.pth aliked_lightglue_v0-1_arxiv.pth"

log() { printf '\033[1m[lhc]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[lhc] %s\033[0m\n' "$*" >&2; exit 1; }

[ -d "$DATA" ] && [ -w "$DATA" ] || die "Data disk $DATA is missing or not writable (set LHC_DATA)"
# /tmp on the server is a 64 MB tmpfs: every tool must use the data disk for temporary files.
export TMPDIR="$DATA/tmp"
export PIP_CACHE_DIR="$TMPDIR/pip" npm_config_cache="$TMPDIR/npm" CONDA_PKGS_DIRS="$CONDA/pkgs"
export MAVEN_OPTS="${MAVEN_OPTS:-} -Djava.io.tmpdir=$TMPDIR"
export PATH="$ENV_PREFIX/bin:$PATH"
unset JAVA_HOME
mkdir -p "$TMPDIR" "$RUN"/{logs,pids,minio,photos,nginx/temp}

pidfile() { if [ "$1" = nginx ]; then echo "$RUN/nginx/nginx.pid"; else echo "$RUN/pids/$1.pid"; fi; }
running() {
  if [ "$1" = postgres ]; then pg_ctl -D "$RUN/pg" status >/dev/null 2>&1; return; fi
  local pid; pid="$(cat "$(pidfile "$1")" 2>/dev/null)" || return 1
  kill -0 "$pid" 2>/dev/null
}
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
need_port() { if port_busy "$2"; then die "Port $2 for $1 is already taken - change it in $ENVFILE"; fi; }

spawn() {  # spawn <name> <command...>: detached from the SSH session so logout does not stop it
  local name="$1"; shift
  setsid nohup "$@" >>"$RUN/logs/$name.log" 2>&1 </dev/null &
  echo $! >"$(pidfile "$name")"
  log "Started $name (pid $!)"
}

wait_http() {  # wait_http <name> <url> [expected substring]
  local i out
  for i in $(seq 1 90); do
    if out="$(curl -fsS --max-time 3 "$2" 2>/dev/null)" && [[ -z "${3:-}" || "$out" == *"$3"* ]]; then return 0; fi
    running "$1" || die "$1 stopped - see: bash $SELF logs $1"
    sleep 2
  done
  die "$1 did not become healthy within 3 minutes - see: bash $SELF logs $1"
}

secret() { python -c "import base64, secrets; $1"; }

write_env() {
  if [ -f "$ENVFILE" ]; then log "Keeping existing $ENVFILE"; return; fi
  local admin; admin="$(secret 'print(secrets.token_urlsafe(15))')"
  (
    umask 077
    cat >"$ENVFILE" <<EOF
# MasterProject on LHC. Secrets live only in this file - never commit it.
WEB_PORT=28080
API_PORT=28003
PHOTO_PORT=28002
S3_PORT=29000
S3_CONSOLE_PORT=29001
PG_PORT=25433
API_HEAP=512m
# Public self-registration (new SPLAT_UPLOADER accounts). Keep "no" on a public server; the admin creates accounts.
ALLOW_REGISTRATION=no
# Address users open in the browser. Once student2.mmclab.eu points at WEB_PORT, set:
# PUBLIC_URL=https://student2.mmclab.eu
PUBLIC_URL=http://localhost:28080
ROOM_ADMIN_USERNAME=admin
ROOM_ADMIN_PASSWORD=$admin
ROOM_JWT_SECRET=$(secret 'print(base64.b64encode(secrets.token_bytes(48)).decode())')
ROOM_DATABASE_PASSWORD=$(secret 'print(secrets.token_hex(16))')
ROOM_S3_ACCESS_KEY=rooms-$(secret 'print(secrets.token_hex(4))')
ROOM_S3_SECRET_KEY=$(secret 'print(secrets.token_hex(24))')
ROOM_ACCOUNT_STORAGE_GIB=20
ROOM_ACCOUNT_PENDING_UPLOADS=3
ROOM_ACCOUNT_ACTIVE_JOBS=2
ROOM_UPLOAD_TTL_HOURS=24
# LHC Digital Twin cameras (optional): API base URL and the path of the token FILE issued by the LHC admin (never the token itself here).
# ROOM_LHC_BASE_URL=https://<lhc host>/api/digital-twin/v1
# ROOM_LHC_TOKEN_FILE=/path/to/lhc-token
# Non-admin usernames allowed to use LHC cameras (comma-separated; administrators always are).
# ROOM_LHC_ACCOUNTS=
# Browser tracking rate of LHC cameras (frames/s) and the per-camera snapshot spacing of the proxy (ms).
# ROOM_LHC_TRACKING_FPS=5
# ROOM_LHC_SNAPSHOT_INTERVAL_MS=100
# Automatic camera location. Unset = on when the alignment dispatcher can run here (GPU jobs on, checked weights from
# localizer-setup), else off; false forces floor points only. The API also needs the dispatcher's heartbeat (younger than 90 s).
# ROOM_LOCALIZER_ENABLED=
# PTZ pan/tilt (LHC device units) that still counts as the same measured pose; LHC telemetry jitters after idle polling.
# ROOM_LHC_PTZ_POSE_TOLERANCE=0.2
EOF
  )
  log "Admin account: admin / $admin   (stored in $ENVFILE)"
}

load_env() {
  [ -f "$ENVFILE" ] || die "Missing $ENVFILE - run: bash $SELF setup"
  set -a; . "$ENVFILE"; set +a
  ALLOW_REGISTRATION="${ALLOW_REGISTRATION:-no}"   # closed unless explicitly enabled
  export ROOM_BROWSER_ORIGINS="$PUBLIC_URL,http://localhost:$WEB_PORT,http://127.0.0.1:$WEB_PORT"
  export ROOM_S3_BUCKET=rooms
}

cmd_setup() {
  df -h "$DATA" | tail -1
  if [ ! -x "$CONDA/bin/conda" ]; then
    log "Installing Miniforge into $CONDA"
    curl -fsSL -o "$TMPDIR/miniforge.sh" \
      https://github.com/conda-forge/miniforge/releases/latest/download/Miniforge3-Linux-x86_64.sh
    bash "$TMPDIR/miniforge.sh" -b -p "$CONDA"
    rm -f "$TMPDIR/miniforge.sh"
  fi
  if [ ! -x "$ENV_PREFIX/bin/python" ]; then
    log "Creating env $ENV_PREFIX (Python 3.12, JDK 21, Maven, Node 22, PostgreSQL 17, nginx, MinIO)"
    "$CONDA/bin/conda" create -y -p "$ENV_PREFIX" --override-channels -c conda-forge \
      python=3.12 openjdk=21 maven nodejs=22 postgresql=17 nginx "minio-server=$MINIO_VERSION"
  elif [ ! -x "$ENV_PREFIX/bin/minio" ]; then
    "$CONDA/bin/conda" install -y -p "$ENV_PREFIX" --override-channels -c conda-forge "minio-server=$MINIO_VERSION"
  fi
  python -m pip install --quiet --upgrade pip
  python -m pip install --quiet -e "$REPO/services/avatar" boto3==1.37.38
  write_env
  load_env
  if [ ! -f "$RUN/pg/PG_VERSION" ]; then
    log "Initialising PostgreSQL cluster in $RUN/pg"
    (umask 077; printf '%s\n' "$ROOM_DATABASE_PASSWORD" >"$TMPDIR/pgpw")
    initdb -D "$RUN/pg" -U rooms --pwfile="$TMPDIR/pgpw" -A scram-sha-256 -E UTF8 --no-locale >/dev/null
    rm -f "$TMPDIR/pgpw"
  fi
  log "Setup done. Next: bash $SELF build"
}

cmd_build() {
  log "Building web (npm ci + vite build)"
  (cd "$REPO/apps/web" && npm ci --no-audit --no-fund && npm run build)
  log "Building room-api (Maven, tests skipped)"
  (cd "$REPO/services/space-api" && mvn -B -q -DskipTests -Dmaven.repo.local="$DATA/m2" package)
  python -m pip install --quiet -e "$REPO/services/avatar"
  log "Build done: $(du -sh "$DIST" | cut -f1) web, $(du -h "$JAR" | cut -f1) jar. Next: bash $SELF start"
}

start_postgres() {
  if running postgres; then log "postgres already running"; else
    need_port postgres "$PG_PORT"
    setsid pg_ctl -D "$RUN/pg" -l "$RUN/logs/postgres.log" -w -t 60 \
      -o "-c listen_addresses=127.0.0.1 -p $PG_PORT -k $RUN/pg" start >/dev/null
    log "Started postgres on 127.0.0.1:$PG_PORT"
  fi
  export PGPASSWORD="$ROOM_DATABASE_PASSWORD"
  psql -h 127.0.0.1 -p "$PG_PORT" -U rooms -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='rooms'" \
    | grep -q 1 || createdb -h 127.0.0.1 -p "$PG_PORT" -U rooms rooms
  unset PGPASSWORD
}

start_minio() {
  if running minio; then log "minio already running"; return; fi
  need_port minio "$S3_PORT"
  spawn minio env MINIO_ROOT_USER="$ROOM_S3_ACCESS_KEY" MINIO_ROOT_PASSWORD="$ROOM_S3_SECRET_KEY" \
    MINIO_API_CORS_ALLOW_ORIGIN="$ROOM_BROWSER_ORIGINS" MINIO_BROWSER=off \
    minio server "$RUN/minio" --address "127.0.0.1:$S3_PORT" --console-address "127.0.0.1:$S3_CONSOLE_PORT"
  wait_http minio "http://127.0.0.1:$S3_PORT/minio/health/live"
  env ROOM_S3_PROVIDER=minio ROOM_S3_ENDPOINT="http://127.0.0.1:$S3_PORT" \
    python "$REPO/services/space-storage/init.py" >>"$RUN/logs/minio.log" 2>&1
}

start_api() {
  if running room-api; then log "room-api already running"; return; fi
  [ -f "$JAR" ] || die "No $JAR - run: bash $SELF build"
  need_port room-api "$API_PORT"
  # Presigned S3 URLs point at PUBLIC_URL; nginx forwards /rooms/ (path-style bucket) to MinIO.
  spawn room-api env SERVER_ADDRESS=127.0.0.1 SERVER_PORT="$API_PORT" \
    ROOM_DATABASE_URL="jdbc:postgresql://127.0.0.1:$PG_PORT/rooms" ROOM_DATABASE_USER=rooms \
    ROOM_AUTH_TRUSTED_PROXIES=127.0.0.1 \
    ROOM_S3_ENDPOINT="http://127.0.0.1:$S3_PORT" ROOM_S3_PUBLIC_ENDPOINT="$PUBLIC_URL" \
    ROOM_LHC_BASE_URL="${ROOM_LHC_BASE_URL:-}" ROOM_LHC_TOKEN_FILE="${ROOM_LHC_TOKEN_FILE:-}" ROOM_LHC_FRESHNESS_MS="${ROOM_LHC_FRESHNESS_MS:-2000}" \
    ROOM_LHC_ACCOUNTS="${ROOM_LHC_ACCOUNTS:-}" ROOM_LHC_RATE_LIMIT="${ROOM_LHC_RATE_LIMIT:-600}" ROOM_LHC_MAX_CONCURRENT="${ROOM_LHC_MAX_CONCURRENT:-8}" \
    ROOM_LHC_SNAPSHOT_INTERVAL_MS="${ROOM_LHC_SNAPSHOT_INTERVAL_MS:-100}" ROOM_LHC_TRACKING_FPS="${ROOM_LHC_TRACKING_FPS:-5}" \
    ROOM_LHC_PTZ_POSE_TOLERANCE="${ROOM_LHC_PTZ_POSE_TOLERANCE:-0.2}" \
    ROOM_LOCALIZER_ENABLED="${ROOM_LOCALIZER_ENABLED:-$(localizer_ready && echo true || echo false)}" ROOM_LOCALIZER_HEARTBEAT="${ROOM_LOCALIZER_HEARTBEAT:-db}" \
    SERVER_TOMCAT_THREADS_MAX="${ROOM_API_THREADS:-32}" SERVER_TOMCAT_THREADS_MIN_SPARE=4 \
    java -Xms128m -Xmx"$API_HEAP" -XX:MaxMetaspaceSize=256m -XX:+UseSerialGC -XX:+ExitOnOutOfMemoryError \
      -Djava.io.tmpdir="$TMPDIR" -jar "$JAR"
  wait_http room-api "http://127.0.0.1:$API_PORT/actuator/health" UP
}

start_photos() {
  if running avatar-photos; then log "avatar-photos already running"; return; fi
  need_port avatar-photos "$PHOTO_PORT"
  spawn avatar-photos env PHOTO_DATA_DIR="$RUN/photos" \
    ROOM_AUTH_API_URL="http://127.0.0.1:$API_PORT/v1/rooms/auth/me" \
    python -m uvicorn avatar_service.photo_api:create_photo_app --factory --host 127.0.0.1 --port "$PHOTO_PORT"
  wait_http avatar-photos "http://127.0.0.1:$PHOTO_PORT/health"
}

gpu_ready() { [ "${GPU_JOBS:-yes}" = yes ] && [ -x "$GPU_ENV/bin/ns-train" ] && [ -f "$RUN/models/ready" ]; }
localizer_ready() {  # automatic camera alignment: GPU jobs on, not turned off, its weights downloaded and intact (localizer-setup)
  local weight
  gpu_ready && [ "${GPU_LOCALIZER:-yes}" = yes ] || return 1
  for weight in $LOCALIZER_WEIGHTS; do [ -s "$RUN/models/torch/hub/checkpoints/$weight" ] || return 1; done
  # Pinned sizes and SHA-256 (stdlib only, ~50 MB read): a truncated download must not switch automatic location on.
  OMP_NUM_THREADS=1 PYTHONPATH="$REPO/services/space-worker" TORCH_HOME="$RUN/models/torch" \
    "$GPU_ENV/bin/python" -m room_worker.localizer_models --check >/dev/null 2>&1
}
clean_localize() {  # alignment folders a stopped dispatcher left behind may hold camera frames (people): never keep them
  local path
  [ -d "$RUN/localize" ] || return 0
  for path in "$RUN"/localize/*; do
    if [[ "$(basename "$path")" =~ ^[0-9a-fA-F-]{36}$ ]]; then rm -rf -- "$path"; fi
  done
  rm -rf -- "$RUN/localize/tmp"
}

gpu_vars() {  # environment of the workers; database and storage secrets never reach the job scripts (gpu_batch.PASSED)
  GPU_VARS=(PATH="$GPU_ENV/bin:$PATH" PYTHONPATH="$REPO/services/space-worker" PYTHONUNBUFFERED=1 QT_QPA_PLATFORM=offscreen
    ROOM_DATABASE_DSN="postgresql://rooms:$ROOM_DATABASE_PASSWORD@127.0.0.1:$PG_PORT/rooms"
    ROOM_S3_ENDPOINT="http://127.0.0.1:$S3_PORT" ROOM_SCRATCH="$RUN/scratch" ROOM_MAX_SCRATCH_GIB="${ROOM_MAX_SCRATCH_GIB:-90}"
    ROOM_S3_THREADS=2 ROOM_GPU_BATCH="$GPU_DIR" ROOM_GPU_STATE="$GPU_STATE" TORCH_HOME="$RUN/models/torch" U2NET_HOME="$RUN/models/rembg"
    ROOM_LOCALIZER_WORK="$RUN/localize" ROOM_LOCALIZER_CACHE="$RUN/localizer-cache" ROOM_LOCALIZER_TORCH_HOME="$RUN/models/torch"
    ROOM_LOCALIZER_CACHE_GIB="${ROOM_LOCALIZER_CACHE_GIB:-8}" ROOM_LOCALIZER_DEVICE="${ROOM_LOCALIZER_DEVICE:-auto}")
}

cmd_localizer_setup() {  # from SSH (network): pinned, checksummed ALIKED + LightGlue weights; the GPU jobs have no network
  log "Downloading the camera-alignment weights into $RUN/models/torch"
  OMP_NUM_THREADS=1 PYTHONPATH="$REPO/services/space-worker" TORCH_HOME="$RUN/models/torch" \
    "$GPU_ENV/bin/python" -m room_worker.localizer_models --download
  log "Automatic camera alignment starts with: bash $SELF restart"
}

cmd_gpu_setup() {
  # Run from SSH (network). The session has no card, so conda is told which CUDA the server's driver runs (13.0 runs 11.8 builds).
  export CONDA_OVERRIDE_CUDA=11.8
  # The session allows few processes ("vfork: Resource temporarily unavailable" with CMake's default parallelism).
  export CMAKE_BUILD_PARALLEL_LEVEL=2 MAX_JOBS=2
  local py="$GPU_ENV/bin/python" pin="$TMPDIR/room-gpu-constraints.txt"
  if [ ! -x "$GPU_ENV/bin/colmap" ]; then
    log "Creating $GPU_ENV: Python 3.10, COLMAP 3.9.1 with CUDA, ffmpeg (the tools of the room-worker image)"
    "$CONDA/bin/conda" create -y -p "$GPU_ENV" --override-channels -c conda-forge python=3.10 "colmap=3.9.1=gpu*" "ffmpeg>=6,<7" git
  fi
  # setuptools 80+ dropped pkg_resources, which torch 2.1's cpp_extension (imported by gsplat) still needs.
  printf 'torch==2.1.2+cu118\ntorchvision==0.16.2+cu118\nnumpy==1.26.4\nopencv-python-headless==4.10.0.84\nsetuptools<70\n' >"$pin"
  "$py" -m pip install --quiet "pip<25" "setuptools<70"
  log "Installing PyTorch (CUDA 11.8), nerfstudio, gsplat and the worker's packages"
  "$py" -m pip install --quiet torch==2.1.2+cu118 torchvision==0.16.2+cu118 --index-url https://download.pytorch.org/whl/cu118
  "$py" -m pip install --quiet -c "$pin" --extra-index-url https://docs.gsplat.studio/whl/pt21cu118 \
    -r "$REPO/services/space-worker/requirements.txt"
  "$py" -m pip uninstall -y -q pyceres 2>/dev/null || true   # conflicts with pycolmap 3.11 (as in the image)
  # Avatar stages: masks run on the CPU on purpose (masks.py), so the CPU onnxruntime is enough.
  "$py" -m pip install --quiet -c "$pin" "rembg==2.0.59" "onnxruntime==1.18.1" "mediapipe==0.10.14" tensorboard
  log "Downloading model weights into $RUN/models (the jobs have no network)"
  mkdir -p "$RUN/models"
  # Files only: loading a model here starts a thread per server core, and this session has 1 CPU and 128 tasks (an onnxruntime
  # session hung for two hours).
  OMP_NUM_THREADS=1 TORCH_HOME="$RUN/models/torch" U2NET_HOME="$RUN/models/rembg" "$py" - <<'EOF'
from rembg.sessions import sessions_class
for session in sessions_class:
    if session.name() in ("u2net_human_seg", "birefnet-general"):   # masks.py
        session.download_models()
import torch
from torchvision.models import AlexNet_Weights   # LPIPS (train.py) wraps torchvision's AlexNet
torch.hub.load_state_dict_from_url(AlexNet_Weights.DEFAULT.url, map_location="cpu")
from mediapipe.python.solutions import download_utils   # skeleton.py: Pose(model_complexity=2)
download_utils.download_oss_model("mediapipe/modules/pose_landmark/pose_landmark_heavy.tflite")
print("models ready")
EOF
  log "Checking the card from a batch job"
  mkdir -p "$GPU_DIR"
  gpu_vars
  env "${GPU_VARS[@]}" python - <<'EOF'
from pathlib import Path
from room_worker import gpu_batch
import os
log = Path(os.environ["ROOM_GPU_BATCH"]) / "check.log"
log.unlink(missing_ok=True)
check = ("import torch, gsplat; from gsplat.cuda._backend import _C; assert torch.cuda.is_available() and _C is not None; "
         "x = torch.rand(4, device='cuda'); print('torch', torch.__version__, torch.cuda.get_device_name(0), 'gsplat', gsplat.__version__)")
result = gpu_batch.run(["bash", "-c", f"python -c \"{check}\" && colmap -h | head -2 && ns-train --help >/dev/null && echo tools ok"],
                       log.parent, log, waiting=lambda reason: print("waiting for the card:", reason))
print(log.read_text())
raise SystemExit(result.returncode)
EOF
  touch "$RUN/models/ready"
  cmd_localizer_setup
  log "GPU workers are ready; they start with: bash $SELF restart"
}

start_gpu_workers() {
  if ! gpu_ready; then log "GPU workers off (GPU_JOBS=${GPU_JOBS:-yes}; set up with: bash $SELF gpu-setup)"; return; fi
  mkdir -p "$RUN/scratch" "$GPU_DIR"
  gpu_vars
  running room-worker || spawn room-worker env "${GPU_VARS[@]}" python -m room_worker
  running room-progress || spawn room-progress env "${GPU_VARS[@]}" python "$REPO/services/space-progress/monitor.py"
  running avatar-worker || spawn avatar-worker env "${GPU_VARS[@]}" PHOTO_DATA_DIR="$RUN/photos" \
    AVATAR_TRAIN_STEPS="${AVATAR_TRAIN_STEPS:-15000}" python "$REPO/services/avatar/multiview/avatar_worker.py"
  if [ "${ROOM_LOCALIZER_ENABLED:-}" != false ] && localizer_ready; then
    mkdir -p "$RUN/localize" "$RUN/localizer-cache"
    running room-localizer || clean_localize
    # One BLAS thread here (numpy would start one per server core against the 128-task limit); the job gets its own counts.
    running room-localizer || spawn room-localizer env "${GPU_VARS[@]}" OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 python -m room_worker.localize_dispatch
  else
    log "Automatic camera alignment off (ROOM_LOCALIZER_ENABLED=${ROOM_LOCALIZER_ENABLED:-auto}, GPU_LOCALIZER=${GPU_LOCALIZER:-yes}; weights: bash $SELF localizer-setup)"
  fi
}

nginx_cmd() { nginx -p "$RUN/nginx" -c "$RUN/nginx/nginx.conf" -e "$RUN/logs/nginx.log" "$@"; }

start_nginx() {
  [ -f "$DIST/index.html" ] || die "No web build - run: bash $SELF build"
  sed -e "s|@RUN@|$RUN|g" -e "s|@DIST@|$DIST|g" -e "s|@WEB_PORT@|$WEB_PORT|g" \
      -e "s|@API_PORT@|$API_PORT|g" -e "s|@PHOTO_PORT@|$PHOTO_PORT|g" -e "s|@S3_PORT@|$S3_PORT|g" \
      "$REPO/deploy/lhc/nginx.conf.template" >"$RUN/nginx/nginx.conf"
  if [ "$ALLOW_REGISTRATION" = yes ]; then
    : >"$RUN/nginx/registration.conf"
  else
    cat >"$RUN/nginx/registration.conf" <<'EOF'
location = /v1/rooms/auth/register {
    default_type application/json;
    return 403 '{"message": "Registration is disabled. Ask the administrator for an account."}';
}
EOF
  fi
  nginx_cmd -t -q || die "nginx config test failed"
  if running nginx; then nginx_cmd -s reload; log "nginx reloaded"; return; fi
  need_port nginx "$WEB_PORT"
  rm -f "$RUN/nginx/web.sock"   # left behind when the environment was restarted; nginx refuses to bind over it
  nginx_cmd
  wait_http nginx "http://127.0.0.1:$WEB_PORT/healthz" ok
  log "Started nginx on 127.0.0.1:$WEB_PORT"
}

cmd_start() {
  start_postgres
  start_minio
  start_api
  start_photos
  start_gpu_workers
  start_nginx
  cmd_status
}

stop_one() {
  local name="$1" pid i
  running "$name" || { rm -f "$(pidfile "$name")"; return 0; }
  pid="$(cat "$(pidfile "$name")")"
  kill "$pid"
  for i in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
  kill -0 "$pid" 2>/dev/null && kill -9 "$pid"
  rm -f "$(pidfile "$name")"
  log "Stopped $name"
}

cmd_stop() {
  local worker
  for worker in $GPU_WORKERS; do stop_one "$worker"; done
  clean_localize
  stop_one nginx
  stop_one avatar-photos
  stop_one room-api
  stop_one minio
  if running postgres; then pg_ctl -D "$RUN/pg" -m fast -w stop >/dev/null; log "Stopped postgres"; fi
}

cmd_status() {
  local s
  for s in postgres minio room-api avatar-photos $GPU_WORKERS nginx; do
    if running "$s"; then printf '  %-14s \033[32mrunning\033[0m\n' "$s"; else printf '  %-14s \033[31mstopped\033[0m\n' "$s"; fi
  done
  printf '  %-14s %s\n' "web health" "$(curl -fsS --max-time 3 "http://127.0.0.1:$WEB_PORT/health/" 2>&1 || true)"
  printf '  %-14s %s\n' "last GPU job" "$(tr -d '\n ' <"$GPU_DIR/status.json" 2>/dev/null || echo none)"
  printf '  %-14s %s\n' "registration" "$([ "$ALLOW_REGISTRATION" = yes ] && echo open || echo closed)"
  echo
  echo "  Test from your PC:  ssh -N -L $WEB_PORT:127.0.0.1:$WEB_PORT lhc-student2   then open http://localhost:$WEB_PORT"
  echo "  Public address:     $PUBLIC_URL"
}

case "${1:-}" in
  setup)   cmd_setup ;;
  build)   load_env; cmd_build ;;
  start)   load_env; cmd_start ;;
  stop)    load_env; cmd_stop ;;
  restart) load_env; cmd_stop; cmd_start ;;
  status)  load_env; cmd_status ;;
  update)  load_env; git -C "$REPO" pull --ff-only; cmd_build; cmd_stop; cmd_start ;;
  gpu-setup) load_env; cmd_gpu_setup ;;
  localizer-setup) load_env; cmd_localizer_setup ;;
  localizer-probe) load_env; gpu_vars; shift
           # The dispatcher's environment (map cache shared with it, so a second run is warm); writes nothing to the database or storage.
           env "${GPU_VARS[@]}" OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 "$GPU_ENV/bin/python" "$REPO/services/space-worker/tests/localizer_cpu_probe.py" "$@" ;;
  logs)   [ -n "${2:-}" ] || die "Usage: bash $SELF logs <postgres|minio|room-api|avatar-photos|nginx|${GPU_WORKERS// /|}>"
           tail -n 100 -f "$RUN/logs/$2.log" ;;
  *)       sed -n '2,12p' "$SELF"; exit 1 ;;
esac
