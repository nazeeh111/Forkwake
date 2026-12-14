import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {parseArgs} from '../cli.mjs';
import {comparison, walkReplies} from '../lib/replies.mjs';
import {handle} from '../lib/runtime.mjs';
import {tinyModule} from './tiny-sequence.mjs';

const command = promisify(execFile);
const CLI = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));

function run(...args) {
  return command(process.execPath, [CLI, ...args]).then(({stdout}) => JSON.parse(stdout));
}

// A deterministic two-step arithmetic control, independent of the scheduler.
function uninterrupted(raw, replies) {
  const input = [...replies];
  const module = new WebAssembly.Module(raw);
  const instance = new WebAssembly.Instance(module, {env: {
    pre_cut() {}, pending_effect() { return input.shift(); }, post_cut() {}
  }});
  const value = instance.exports.run(7);
  assert.deepEqual(input, []);
  return value;
}

test('bounded CLI requires two explicit signed sequences', () => {
  const args = ['compare', '--workspace', 'sample', '--left', '1,0', '--right', '-1', '--out', 'result'];
  assert.deepEqual(parseArgs(args).right, [-1]);
  for (const seconds of ['0', '600.5', '601', '1e3']) {
    assert.throws(() => parseArgs([...args, '--prepare-seconds', seconds]), /1 to 600/);
  }
  for (const command of [args, ['capture', '--script', 'demo.js', '--out', 'out'],
                         ['continue', '--workspace', 'sample', '--responses', '1', '--out', 'out']]) {
    assert.equal(parseArgs([...command, '--prepare-seconds', '600']).prepareDeadlineMs, 600000);
  }
  for (const bad of [args.slice(0, -2), [...args, '--left', '1'], [...args, '--responses', '1'],
                     args.with(6, '1,,2'), args.with(6, '2147483648'), args.with(6, Array(33).fill(1).join(','))]) {
    assert.throws(() => parseArgs(bad));
  }
});

test('one import, one common step and two terminal replies match raw execution', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'forkwake-compare-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const raw = tinyModule(), moduleBase64 = raw.toString('base64');
  const {snapshot} = await handle({operation: 'sequence-capture', moduleBase64, entry: 'run', args: [7]});
  const source = path.join(dir, 'input.forkwake');
  const original = JSON.stringify({schema: 'forkwake.workspace', version: 2, branches: [], snapshot,
    module: {name: 'tiny.wasm', dataBase64: moduleBase64, sha256: sha(raw)}, settings: {entry: 'run', args: [7]}});
  await fs.writeFile(source, original);
  const out = path.join(dir, 'pair');
  const args = ['compare', '--workspace', source, '--left', '1,1', '--right', '1,-1', '--out', out];
  const summary = await run(...args), report = await read(path.join(out, summary.comparison));
  assert.equal(summary.workspaceSha256, sha(original));
  assert.equal(report.execution.workspaceImports, 1);
  assert.equal(report.execution.preparationDeadlineMs, 90000);
  assert.equal(report.execution.workerDeadlineMs, 30000);
  assert.equal(report.execution.prefixIndependentlyReexecutedForImport, true);
  assert.equal(report.execution.branchPrefixReexecuted, false);
  assert.equal(report.nodes.length, 4);
  assert.equal(summary.requestedAdvances, 4);
  assert.equal(summary.executedAdvances, 3);
  assert.equal(summary.sharedAdvances, 1);
  assert.equal(summary.firstDifferentReply.ordinal, 2);
  assert.equal(summary.sameReturnI32, false);
  assert.equal(summary.sameEmittedText, null);
  for (const side of ['left', 'right']) {
    const branch = report[side], final = report.nodes.find(node => node.nodeId === branch.nodeId);
    assert.equal(final.parentId, summary.sharedNodeId);
    assert.equal(branch.returnI32, uninterrupted(raw, branch.replies));
    assert.equal(branch.workspace, null);
    assert.deepEqual(final.responses, branch.replies);
    assert.deepEqual(branch, summary[side]);
  }
  assert.ok(report.nodes.every(node => !Object.hasOwn(node, 'snapshot') && !Object.hasOwn(node, 'finalMemoryBase64')));
  await assert.rejects(run(...args), /already exists/);
  assert.deepEqual(await read(path.join(out, summary.comparison)), report);
  assert.equal(await fs.readFile(source, 'utf8'), original);

  const stopped = path.join(dir, 'stopped');
  await assert.rejects(run(...args.with(6, '1,-1,0').with(8, stopped)), /Unused responses/);
  await assert.rejects(fs.stat(path.join(stopped, 'comparison.json')), {code: 'ENOENT'});
  const partial = await run(...args.with(4, '1').with(8, stopped), '--prepare-seconds', '400');
  const configured = await read(path.join(stopped, partial.comparison));
  assert.equal(configured.execution.preparationDeadlineMs, 400000);
  assert.equal(configured.execution.workerDeadlineMs, 30000);
  assert.equal(partial.relation, 'left-prefix');
  assert.equal(partial.left.status, 'captured');
  assert.equal(partial.left.returnI32, null);
  assert.equal(partial.sameReturnI32, null);
  assert.equal(partial.firstDifferentReply, null);
  const resume = path.join(dir, 'resume');
  await run('continue', '--workspace', path.join(stopped, partial.left.workspace), '--responses', '1', '--out', resume);
  const resumed = await read(path.join(resume, 'outcomes.json'));
  assert.equal(resumed.execution.importReexecutedDecisions, 1);
  assert.equal(resumed.final.summary.returnI32, summary.left.returnI32);
});

test('prefix and equality controls count actual advances, including an already answered decision', async () => {
  const root = {nodeId: 'n0', status: 'captured', additionalResponses: [], summary: {decisionCount: 1}};
  async function check(left, right) {
    const edges = [];
    const result = await walkReplies({root, snapshot: [], left, right, async advance(snapshot, edge) {
      const replies = [...snapshot, edge.response];
      assert.deepEqual(replies, edge.additionalResponses);
      edges.push(replies);
      const done = replies.length === 2;
      const summary = {decisionCount: replies.length + 1, pending: [1, 2, 3, 4]};
      if (done) summary.returnI32 = replies[0] + replies[1];
      return {node: {...edge, summary, status: done ? 'completed' : 'captured'}, snapshot: done ? null : replies};
    }});
    const report = comparison(result);
    assert.equal(report.executedAdvances, edges.length);
    assert.equal(new Set(edges.map(x => x.join(','))).size, edges.length);
    return report;
  }
  const same = await check([1], [1]);
  assert.equal(same.executedAdvances, 1);
  assert.equal(same.relation, 'identical-replies');
  assert.equal(same.left.nodeId, same.right.nodeId);
  assert.equal(same.sameReturnI32, null);
  const different = await check([-1], [1]);
  assert.notEqual(different.left.workspace, different.right.workspace);
  assert.equal(different.firstDifferentReply.ordinal, 2);
  const equalResult = await check([2, 0], [1, 1]);
  assert.equal(equalResult.relation, 'diverged');
  assert.equal(equalResult.sameReturnI32, true);
  assert.equal((await check([1, 1], [1])).relation, 'right-prefix');
  await assert.rejects(check([1, 2], [1, 2, 3]), /Unused responses/);
  await assert.rejects(check(Array(32).fill(1), [2]), /including history/);
});

test('matching JavaScript return codes and emitted text are separate observations', async () => {
  const root = {nodeId: 'n0', additionalResponses: [], summary: {decisionCount: 2, pending: [4, 3, 2, 1]},
    report: {kind: 'javascript', pendingLabel: 'Select output'}};
  const left = [1], right = [-1];
  const result = await walkReplies({root, snapshot: {}, left, right, async advance(snapshot, edge) {
    // The arguments can change while a worker is returning.
    right[0] = 1;
    const report = {kind: 'javascript', output: String(edge.response)};
    return {node: {...edge, report, status: 'completed', summary: {returnI32: -3}}};
  }});
  const report = comparison(result);
  assert.equal(report.sameReturnI32, true);
  assert.equal(report.sameEmittedText, false);
  assert.deepEqual(report.firstDifferentReply, {
    ordinal: 3, label: 'Select output', pending: [4, 3, 2, 1], left: 1, right: -1
  });
});
