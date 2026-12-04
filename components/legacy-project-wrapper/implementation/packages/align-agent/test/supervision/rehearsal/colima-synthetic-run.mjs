import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';

export const IMAGE_ID = 'sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9';
const RUN_LABEL = 'org.liminal.align.synthetic-colima-run';
const ID = /^[a-f0-9]{64}$/;
const BASE = fileURLToPath(new URL('.', import.meta.url));
const FIXTURE = new URL('../../../native/codex-sandbox-rehearsal/fixed-observation.cjs', import.meta.url);
const ENTRYPOINT = '/usr/local/bin/node';
// Keep the executed fixture bytes exact; intentional fixture edits require a new pin.
const FIXTURE_SHA256 = '9e425ec303ea044e86162160f70e13fba2864d274d6a3957192dd1f79fd00796';
const FIXTURE_DEST = '/snapshot';
const ARG = '/snapshot/fixed-observation.cjs';
const FIXED_REQUEST = 'align-fixture:observe:v1\n';
const FIXED_REPLY = 'align-fixture:observed:v1\n';
const FIXED_ENV = [
  'HOME=/nonexistent',
  'NODE_VERSION=24.22.2',
  'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  'YARN_VERSION=1.22.22',
];
const COMMAND_MS = 8000;
const MEMORY = 128 * 1024 * 1024;
const empty = (value) => value === null || (Array.isArray(value) && value.length === 0);

async function localDocker() {
  if (process.platform !== 'darwin') throw new Error('unsupported host');
  const socket = join(userInfo().homedir, '.colima/default/docker.sock');
  if (await realpath(socket) !== socket || !(await lstat(socket)).isSocket()) throw new Error('not local Colima');
  for (const binary of ['/opt/homebrew/bin/docker', '/usr/local/bin/docker']) {
    try {
      if ((await lstat(await realpath(binary))).isFile()) return { binary, socket };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error('Docker CLI unavailable');
}

// No shell, ambient environment or normal Docker config. Bound each CLI call and
// retain no raw diagnostics in the receipt. The attach path has the same bounds.
function dockerClient({ binary, socket }, config) {
  return (args, input = '') => new Promise((resolve, reject) => {
    let stdinFailed = false;
    const child = execFile(binary, ['--config', config, '--host', `unix://${socket}`, ...args], {
      cwd: config,
      env: { HOME: config, PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
      encoding: 'utf8', maxBuffer: args[0] === 'start' ? 128 : 64 * 1024,
      timeout: COMMAND_MS, killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => {
      if (error || stderr || stdinFailed) reject(new Error('Docker command unconfirmed'));
      else resolve(stdout);
    });
    child.stdin.on('error', () => { stdinFailed = true; });
    child.stdin.end(input);
  });
}

// Pure read-only assertion used by both the runner and the offline drift tests.
export function hasExpectedContainerConfig(record, { id, run, snapshot }) {
  const { Config: cfg, HostConfig: host, Mounts: mounts, NetworkSettings: net, State: state } = record ?? {};
  if (!cfg || !host || !net || !state || !Array.isArray(mounts) || mounts.length !== 1) return false;
  const [mount] = mounts;
  return record.Id === id && record.Image === IMAGE_ID && record.Name === `/align-colima-fixture-${run}` &&
    state.Status === 'created' && state.Running === false &&
    cfg.Image === IMAGE_ID && cfg.User === '65534:65534' && cfg.WorkingDir === '/' &&
    cfg.OpenStdin === true && cfg.StdinOnce === true && cfg.AttachStdin === true &&
    cfg.AttachStdout === true && cfg.AttachStderr === true && cfg.Tty === false &&
    same(cfg.Entrypoint, [ENTRYPOINT]) && same(cfg.Cmd, [ARG]) &&
    Array.isArray(cfg.Env) && same([...cfg.Env].sort(), FIXED_ENV) && cfg.Labels?.[RUN_LABEL] === run &&
    cfg.Volumes === null && cfg.ExposedPorts == null && same(cfg.Healthcheck?.Test, ['NONE']) &&
    host.NetworkMode === 'none' && host.IpcMode === 'none' && host.PidMode === '' &&
    host.UTSMode === '' && host.CgroupnsMode === 'private' && empty(host.Links) && empty(host.GroupAdd) &&
    host.Privileged === false && host.ReadonlyRootfs === true && host.AutoRemove === false &&
    host.PublishAllPorts === false && Object.keys(host.PortBindings ?? {}).length === 0 &&
    host.RestartPolicy?.Name === 'no' && host.LogConfig?.Type === 'none' &&
    same(host.CapDrop, ['ALL']) && empty(host.CapAdd) && same(host.SecurityOpt, ['no-new-privileges:true']) &&
    empty(host.Devices) && empty(host.DeviceRequests) && empty(host.DeviceCgroupRules) &&
    empty(host.Binds) && empty(host.VolumesFrom) && Object.keys(host.Tmpfs ?? {}).length === 0 &&
    same(host.Mounts, [{ Type: 'bind', Source: snapshot, Target: FIXTURE_DEST, ReadOnly: true,
      BindOptions: { NonRecursive: true } }]) &&
    host.Memory === MEMORY && host.MemorySwap === MEMORY && host.PidsLimit === 32 && host.NanoCpus === 1000000000 &&
    mount?.Type === 'bind' && mount.Source === snapshot && mount.Destination === FIXTURE_DEST &&
    mount.RW === false && mount.Propagation === 'rprivate' &&
    net.Networks !== null && typeof net.Networks === 'object' && !Array.isArray(net.Networks) &&
    Object.keys(net.Networks).every((name) => name === 'none') && Object.keys(net.Ports ?? {}).length === 0;
}

async function ownedIds(docker, run) {
  const raw = (await docker(['ps', '--all', '--no-trunc', '--quiet', '--filter', `label=${RUN_LABEL}=${run}`])).trim();
  const ids = raw ? raw.split('\n') : [];
  if (ids.some((id) => !ID.test(id))) throw new Error('unexpected container identity');
  return ids;
}

// This has no caller inputs and must never be exposed as a server/agent tool.
export async function runColimaSyntheticRehearsal() {
  const run = randomUUID();
  let dir, docker, id;
  let createAttempted = false;
  const receipt = {
    rehearsalOnly: true,
    outcome: 'unconfirmed',
    liveCodexStop: 'unconfirmed',
    run,
    config: 'unconfirmed',
    observation: 'unconfirmed',
    fixtureExit: 'unconfirmed',
    containerCleanup: 'not-created',
    snapshotCleanup: 'not-created',
    stage: 'local-docker',
  };
  try {
    const local = await localDocker();
    receipt.stage = 'fixture';
    dir = await mkdtemp(join(await realpath(BASE), '.colima-run-'));
    if (/[\r\n,]/.test(dir)) throw new Error('unexpected snapshot path');
    const config = join(dir, 'client');
    const snapshot = join(dir, 'snapshot');
    await mkdir(config, { mode: 0o700 });
    await mkdir(snapshot, { mode: 0o755 });
    await chmod(snapshot, 0o755);
    await writeFile(join(snapshot, 'marker.txt'), 'align synthetic marker v1\n', { flag: 'wx', mode: 0o444 });
    const fixture = await readFile(FIXTURE);
    if (createHash('sha256').update(fixture).digest('hex') !== FIXTURE_SHA256) throw new Error('fixture bytes drifted');
    await writeFile(join(snapshot, 'fixed-observation.cjs'), fixture, { flag: 'wx', mode: 0o444 });
    await chmod(join(snapshot, 'marker.txt'), 0o444);
    await chmod(join(snapshot, 'fixed-observation.cjs'), 0o444);

    docker = dockerClient(local, config);
    receipt.stage = 'cached-image';
    const image = await docker(['image', 'inspect', '--format', '{{.Id}} {{.Os}}', IMAGE_ID]);
    if (image !== `${IMAGE_ID} linux\n`) throw new Error('cached pin not confirmed');
    receipt.stage = 'create';
    if ((await ownedIds(docker, run)).length !== 0) throw new Error('unexpected existing container');
    createAttempted = true;
    const result = (await docker([
      'create', '--pull=never', '--name', `align-colima-fixture-${run}`, '--label', `${RUN_LABEL}=${run}`,
      '--interactive', '--network=none', '--ipc=none', '--cgroupns=private', '--read-only', '--user=65534:65534', '--workdir=/',
      '--cap-drop=ALL', '--security-opt=no-new-privileges:true', '--restart=no', '--log-driver=none', '--no-healthcheck',
      '--memory=128m', '--memory-swap=128m', '--pids-limit=32', '--cpus=1', '--env=HOME=/nonexistent',
      '--mount', `type=bind,source=${snapshot},target=${FIXTURE_DEST},readonly,bind-recursive=disabled`,
      '--entrypoint', ENTRYPOINT, IMAGE_ID, ARG,
    ])).trim();
    if (!ID.test(result)) throw new Error('unexpected create result');
    id = result;

    receipt.stage = 'config';
    const records = JSON.parse(await docker(['container', 'inspect', id]));
    if (!Array.isArray(records) || records.length !== 1 ||
        !hasExpectedContainerConfig(records[0], { id, run, snapshot })) throw new Error('configuration drift');
    receipt.config = 'observed';

    receipt.stage = 'stdio';
    const reply = await docker(['start', '--attach', '--interactive', id], FIXED_REQUEST);
    if (reply !== FIXED_REPLY) throw new Error('fixed reply not observed');
    receipt.observation = 'observed';

    receipt.stage = 'exit';
    const state = JSON.parse(await docker(['container', 'inspect', '--format', '{{json .State}}', id]));
    if (state.Status !== 'exited' || state.Running !== false || state.ExitCode !== 0 ||
        state.OOMKilled !== false || state.Error !== '' || !Number.isFinite(Date.parse(state.FinishedAt)) ||
        Date.parse(state.FinishedAt) <= 0) throw new Error('fixture exit not observed');
    receipt.fixtureExit = 'observed';
    receipt.stage = 'cleanup';
  } catch {
    // Raw Docker output can include paths, and is never emitted as evidence.
  } finally {
    if (createAttempted) {
      receipt.containerCleanup = 'unconfirmed';
      try {
        const owned = await ownedIds(docker, run);
        if (owned.length === 1 && (!id || owned[0] === id)) {
          const [candidate] = owned;
          const owner = await docker(['container', 'inspect', '--format',
            `{{.Id}} {{.Name}} {{index .Config.Labels "${RUN_LABEL}"}}`, candidate]);
          if (owner === `${candidate} /align-colima-fixture-${run} ${run}\n` &&
              await docker(['container', 'rm', '--force', candidate]) === `${candidate}\n` &&
              (await ownedIds(docker, run)).length === 0) receipt.containerCleanup = 'observed';
        }
      } catch {
        // A failed query or an absent container alone is not cleanup evidence.
      }
    }
    if (dir) {
      receipt.snapshotCleanup = 'unconfirmed';
      try {
        await rm(dir, { recursive: true });
        receipt.snapshotCleanup = 'observed';
      } catch {
        // Leave the receipt unconfirmed rather than broadening cleanup scope.
      }
    }
  }
  if (receipt.stage === 'cleanup' && receipt.containerCleanup === 'observed' && receipt.snapshotCleanup === 'observed') {
    receipt.outcome = 'observed';
    receipt.stage = 'complete';
  }
  return Object.freeze(receipt);
}
