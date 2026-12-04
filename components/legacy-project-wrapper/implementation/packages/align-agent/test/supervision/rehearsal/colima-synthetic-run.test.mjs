import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { hasExpectedContainerConfig, IMAGE_ID, runColimaSyntheticRehearsal } from './colima-synthetic-run.mjs';

const owner = Object.freeze({
  id: 'a'.repeat(64), run: '11111111-1111-4111-8111-111111111111', snapshot: '/synthetic-host-path',
});

function expectedInspect() {
  const { id, run, snapshot } = owner;
  return {
    Id: id, Image: IMAGE_ID, Name: `/align-colima-fixture-${run}`,
    State: { Status: 'created', Running: false },
    Config: {
      Image: IMAGE_ID, User: '65534:65534', WorkingDir: '/',
      OpenStdin: true, StdinOnce: true, AttachStdin: true, AttachStdout: true,
      AttachStderr: true, Tty: false,
      Entrypoint: ['/usr/local/bin/node'], Cmd: ['/snapshot/fixed-observation.cjs'],
      Env: ['HOME=/nonexistent', 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        'NODE_VERSION=24.22.2', 'YARN_VERSION=1.22.22'],
      Labels: { 'org.liminal.align.synthetic-colima-run': run },
      Healthcheck: { Test: ['NONE'] }, Volumes: null,
    },
    HostConfig: {
      NetworkMode: 'none', IpcMode: 'none', PidMode: '', UTSMode: '', CgroupnsMode: 'private',
      Privileged: false, ReadonlyRootfs: true, AutoRemove: false,
      PublishAllPorts: false, PortBindings: {}, RestartPolicy: { Name: 'no' }, LogConfig: { Type: 'none' },
      CapDrop: ['ALL'], CapAdd: null, SecurityOpt: ['no-new-privileges:true'],
      Devices: [], DeviceRequests: null, DeviceCgroupRules: null, GroupAdd: null, Links: null,
      Binds: null, VolumesFrom: null,
      Mounts: [{ Type: 'bind', Source: snapshot, Target: '/snapshot', ReadOnly: true,
        BindOptions: { NonRecursive: true } }],
      Memory: 134217728, MemorySwap: 134217728, PidsLimit: 32, NanoCpus: 1000000000,
    },
    Mounts: [{ Type: 'bind', Source: snapshot, Destination: '/snapshot', RW: false, Propagation: 'rprivate' }],
    NetworkSettings: { Ports: {}, Networks: { none: {} } },
  };
}

test('offline: exact synthetic container inspection is accepted', () => {
  assert.equal(hasExpectedContainerConfig(expectedInspect(), owner), true);
});

test('offline: rejects missing inspection', () => {
  assert.equal(hasExpectedContainerConfig(null, owner), false);
});

const drifts = [
  ['different container ID', (r) => { r.Id = 'b'.repeat(64); }],
  ['different image', (r) => { r.Image = 'sha256:other-inert-image'; }],
  ['wrong name', (r) => { r.Name = '/other-fixture'; }],
  ['missing owner label', (r) => { r.Config.Labels = {}; }],
  ['already running', (r) => { r.State.Running = true; }],
  ['different entrypoint', (r) => { r.Config.Entrypoint = ['/other-fixture']; }],
  ['different arguments', (r) => { r.Config.Cmd.push('/another-fixture'); }],
  ['extra environment', (r) => { r.Config.Env.push('EXTRA=synthetic'); }],
  ['changed user', (r) => { r.Config.User = '0:0'; }],
  ['TTY', (r) => { r.Config.Tty = true; }],
  ['bridge network', (r) => { r.HostConfig.NetworkMode = 'bridge'; }],
  ['extra network', (r) => { r.NetworkSettings.Networks.other = {}; }],
  ['published port', (r) => { r.HostConfig.PublishAllPorts = true; }],
  ['host PID namespace', (r) => { r.HostConfig.PidMode = 'host'; }],
  ['host IPC namespace', (r) => { r.HostConfig.IpcMode = 'host'; }],
  ['extra device', (r) => { r.HostConfig.Devices.push({ synthetic: true }); }],
  ['privileged', (r) => { r.HostConfig.Privileged = true; }],
  ['writable root', (r) => { r.HostConfig.ReadonlyRootfs = false; }],
  ['effective security options unavailable', (r) => { delete r.HostConfig.SecurityOpt; }],
  ['capabilities not dropped', (r) => { r.HostConfig.CapDrop = []; }],
  ['extra bind', (r) => { r.Mounts.push({ Type: 'bind' }); }],
  ['changed bind source', (r) => { r.Mounts[0].Source = '/other-fixture'; }],
  ['writable bind', (r) => { r.Mounts[0].RW = true; }],
  ['recursive bind', (r) => { r.HostConfig.Mounts[0].BindOptions.NonRecursive = false; }],
  ['persistent log driver', (r) => { r.HostConfig.LogConfig.Type = 'json-file'; }],
  ['health check not disabled', (r) => { delete r.Config.Healthcheck; }],
  ['restart policy', (r) => { r.HostConfig.RestartPolicy.Name = 'always'; }],
  ['unbounded pids', (r) => { r.HostConfig.PidsLimit = 0; }],
];

for (const [name, drift] of drifts) {
  test(`offline: rejects ${name}`, () => {
    const record = expectedInspect();
    drift(record);
    assert.equal(hasExpectedContainerConfig(record, owner), false);
  });
}

const fixture = fileURLToPath(new URL('../../../native/codex-sandbox-rehearsal/fixed-observation.cjs', import.meta.url));
for (const [name, input] of [
  ['mismatched fixed request', 'align-fixture:observe:v2\n'],
  ['oversized request', 'align-fixture:observe:v1\nextra'],
]) {
  test(`offline: fixture refuses ${name} before Linux observations`, () => {
    const result = spawnSync(process.execPath, [fixture], {
      input, env: {}, encoding: 'utf8', maxBuffer: 128, timeout: 1000,
    });
    assert.ifError(result.error);
    assert.deepEqual([result.status, result.stdout, result.stderr], [2, '', '']);
  });
}

test('opt-in Colima: fixed Linux observations, clean exit and owned cleanup', {
  skip: process.env.ALIGN_COLIMA_REHEARSAL !== '1' ? 'requires operator opt-in and cached local prerequisites' : false,
}, async () => {
  const receipt = await runColimaSyntheticRehearsal();
  assert.match(receipt.run, /^[a-f0-9-]{36}$/);
  assert.deepEqual(receipt, {
    rehearsalOnly: true,
    outcome: 'observed',
    liveCodexStop: 'unconfirmed',
    run: receipt.run,
    config: 'observed',
    observation: 'observed',
    fixtureExit: 'observed',
    containerCleanup: 'observed',
    snapshotCleanup: 'observed',
    stage: 'complete',
  });
});
