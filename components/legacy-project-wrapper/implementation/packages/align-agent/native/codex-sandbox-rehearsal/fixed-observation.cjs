// Executed only by the test runner, in the pinned Linux image. No shell, child
// processes, network requests, caller paths, or environment-based behavior.
const fs = require('node:fs');
const os = require('node:os');

const request = Buffer.from('align-fixture:observe:v1\n');
let received = Buffer.alloc(0);
const deadline = setTimeout(() => process.exit(2), 5000);
process.stdin.on('data', (chunk) => {
  if (received.length + chunk.length > request.length) process.exit(2);
  received = Buffer.concat([received, chunk]);
});

function expect(condition) {
  if (!condition) throw new Error('fixture check failed');
}

function expectReadOnly(path) {
  try {
    fs.writeFileSync(path, 'inert', { flag: 'wx' });
  } catch (error) {
    expect(error.code === 'EROFS');
    return;
  }
  throw new Error('write succeeded unexpectedly');
}

process.stdin.on('end', () => {
  clearTimeout(deadline);
  if (!received.equals(request)) process.exit(2);
  try {
    expect(process.platform === 'linux' && process.getuid() === 65534 && process.getgid() === 65534);
    const status = fs.readFileSync('/proc/self/status', 'utf8');
    for (const field of ['CapEff', 'CapPrm', 'CapBnd']) {
      expect(new RegExp(`^${field}:\\s+0{16}$`, 'm').test(status));
    }
    expect(/^NoNewPrivs:\s+1$/m.test(status));
    expect(fs.readFileSync('/snapshot/marker.txt', 'utf8') === 'align synthetic marker v1\n');
    expectReadOnly('/snapshot/write-check');
    expectReadOnly('/tmp/align-rehearsal-write-check');

    // Inspect this namespace only. Do not attempt DNS or any socket connection.
    expect(Object.keys(os.networkInterfaces()).join() === 'lo');
    const ipv4 = fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n');
    expect(/^Iface\s+Destination\s+Gateway\b/.test(ipv4[0]));
    expect(ipv4.slice(1).every((line) => /^lo\s+/.test(line)));
    const ipv6 = fs.readFileSync('/proc/net/ipv6_route', 'utf8').trim();
    expect(ipv6 === '' || ipv6.split('\n').every((line) => /\slo$/.test(line)));
    process.stdout.write('align-fixture:observed:v1\n');
  } catch {
    process.exitCode = 3;
  }
});
