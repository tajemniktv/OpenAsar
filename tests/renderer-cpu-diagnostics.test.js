const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { test } = require('node:test');
const watch = require('../src/utils/rendererCpuDiagnostics');

test('CPU samples report bounded public locations without retaining raw URLs or opaque function names', () => {
  const profile = {
    startTime: 100000,
    endTime: 600000,
    nodes: [
      { id: 1, callFrame: { functionName: '(root)' }, children: [2, 3] },
      { id: 2, callFrame: { functionName: '(idle)' } },
      { id: 3, children: [4], callFrame: { functionName: 'discard-function', url: 'https://discord.com/assets/240406.9249439b2436496b.js?fixture-query', lineNumber: 0, columnNumber: 24 } },
      { id: 4, callFrame: { functionName: 'opaque-function' } }
    ],
    samples: [2, 2, 2, 3, 3, 3, 4, 4, 4, 4, 4, 4],
    timeDeltas: Array(12).fill(20000)
  };
  const [sample] = watch.summarizeProfile(profile, { start: 1700000000000, kind: 'synchronized' });
  assert.equal(sample.at, 1700000000000);
  assert.equal(sample.durationMs, 250);
  assert.equal(sample.sampleCount, 9);
  assert.equal(sample.sampledBusyMs, 180);
  assert.equal(sample.samplingIntervalMs, 20);
  assert.equal(sample.stacks[0].sampledAncestor, true);
  assert.equal(sample.stacks[0].id, '240406.9249439b2436496b');
  assert.equal(sample.stacks[0].column, 24);
  assert.equal(sample.stacks[1].sampledAncestor, undefined);
  assert.doesNotMatch(JSON.stringify(sample), /https|fixture-query|discard-function|opaque-function/);
});

test('CPU timing uses observed sample deltas across bucket edges and bounds isolated gaps', () => {
  const profile = {
    startTime: 0,
    endTime: 900000,
    nodes: [
      { id: 1, callFrame: { functionName: '(idle)' } },
      { id: 2, callFrame: { functionName: '(program)' } },
      { id: 3, callFrame: { functionName: '(garbage collector)' } }
    ],
    samples: [...Array(240).fill(2), 3, ...Array(245).fill(2), 2, 1],
    timeDeltas: [...Array(240).fill(1000), 20000, ...Array(245).fill(1000), 350000, 20000]
  };
  const buckets = watch.summarizeProfile(profile, { start: 1700000000000, kind: 'synchronized' });
  assert.deepEqual(buckets.map(bucket => [bucket.at, bucket.sampledBusyMs]), [[1700000000000, 250], [1700000000250, 250]]);
  assert.ok(buckets.every(bucket => bucket.sampleCount > 200));
  assert.deepEqual(buckets.map(bucket => bucket.stacks.find(stack => stack.owner === 'runtime-gc').durationMs), [10, 10]);
  assert.ok(buckets.every(bucket => bucket.stacks.reduce((sum, stack) => sum + stack.durationMs, 0) === 250));
});

test('renderer CPU profiling leaves existing debugger sessions alone and resumes after DevTools closes', async () => {
  const channel = new EventEmitter();
  let attached = true;
  let externalDebugger = true;
  let visibleDevTools = true;
  const commands = [];
  channel.isAttached = () => attached;
  channel.attach = () => { assert.equal(externalDebugger, false); attached = true; };
  channel.detach = () => {
    assert.equal(externalDebugger, false);
    attached = false;
    channel.emit('detach');
  };
  channel.sendCommand = async method => { commands.push(method); return {}; };

  const contents = new EventEmitter();
  contents.debugger = channel;
  contents.getURL = () => 'https://discord.com/channels/@me';
  contents.isDestroyed = () => false;
  contents.isDevToolsOpened = () => visibleDevTools;
  const win = new EventEmitter();
  win.webContents = contents;
  const states = new EventEmitter();
  watch(() => assert.fail('No sampling segment should finish in this fixture'), state => states.emit(state))(win);
  const skipped = once(states, 'renderer-cpu-debugger-in-use');
  contents.emit('did-navigate');
  await skipped;
  assert.equal(attached, true);
  assert.deepEqual(commands, []);

  externalDebugger = false;
  visibleDevTools = false;
  attached = false;
  const started = once(states, 'renderer-cpu-started');
  contents.emit('devtools-closed');
  await started;
  assert.deepEqual(commands, ['Profiler.enable', 'Profiler.setSamplingInterval', 'Performance.enable', 'Profiler.start']);
  contents.emit('devtools-opened');
  assert.equal(attached, false);
});
