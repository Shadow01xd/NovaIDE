import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../src/renderer/utils/agent-task-state.js', import.meta.url), 'utf8');
const { createTaskState } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const state = options => createTaskState({ request: 'Fix the existing project', workspace: 'C:/project', now: () => 1234, ...options });
const checks = [{ id: 'test', label: 'Tests', command: 'npm test' }, { id: 'build', label: 'Build', command: 'npm run build' }];
const passed = ids => ({ status: 'passed', checks: ids.map(id => ({ id, status: 'passed', exitCode: 0, stdout: id + ' passed', stderr: '' })) });

test('plans keep stable IDs, reject ambiguous states and guard verification completion', () => {
  const task = state();
  task.updatePlan([{ title: 'Inspect files', status: 'in_progress' }, { id: 'verify', title: 'Verify results', status: 'pending', kind: 'verification' }]);
  const first = task.plan[0].id;
  task.updatePlan([{ title: 'Inspect files', status: 'completed' }, { id: 'verify', title: 'Run selected checks', status: 'in_progress' }]);
  assert.equal(task.plan[0].id, first);
  assert.equal(task.plan[1].kind, 'verification');
  assert.throws(() => task.updatePlan([{ id: 'verify', title: 'Run checks', kind: 'verification', status: 'completed' }]), /comprobaciones reales/);
  assert.throws(() => task.updatePlan([{ id: 'verify', title: 'Skip checks', kind: 'work', status: 'completed' }]), /omitir sus comprobaciones/);
  assert.throws(() => task.updatePlan([{ title: 'One', status: 'in_progress' }, { title: 'Two', status: 'in_progress' }]), /Solo un paso/);
  assert.throws(() => task.updatePlan(Array.from({ length: 11 }, (_, index) => ({ title: String(index), status: 'pending' }))), /10 pasos/);
  assert.throws(() => task.updatePlan([{ id: 'same', title: 'A', status: 'pending' }, { id: 'same', title: 'B', status: 'pending' }]), /únicos/);
  assert.equal(task.plan.length, 2);
});

test('verification only passes when every selected real check has a zero exit code', () => {
  const task = state();
  task.recordMutation({ tool: 'search_replace', paths: ['src/app.js'] });
  task.updatePlan([{ title: 'Edit files', status: 'completed' }, { title: 'Verify', status: 'pending', kind: 'verification' }]);
  task.beginVerification(checks);
  const incomplete = task.finishVerification(passed(['test']));
  assert.equal(incomplete.status, 'failed');
  assert.equal(incomplete.retry, true);
  assert.match(incomplete.feedback, /No se recibió el resultado/);
  assert.equal(task.canComplete().complete, false);
  task.beginVerification(checks);
  const invalid = task.finishVerification({ status: 'passed', checks: [{ id: 'test', status: 'passed', exitCode: 1 }, { id: 'build', status: 'passed', exitCode: 0 }] });
  assert.equal(invalid.verified, false);
  task.beginVerification(checks);
  assert.equal(task.finishVerification(passed(['test', 'build'])).verified, true);
  assert.equal(task.canComplete().verified, true);
  assert.equal(task.plan.at(-1).status, 'completed');
});

test('a mutation invalidates old verification and refuses a late result for an earlier revision', () => {
  const task = state();
  task.recordMutation({ tool: 'write_file', paths: ['src/a.js'] });
  const original = task.beginVerification(checks);
  task.recordMutation({ tool: 'write_file', paths: ['src/b.js'] });
  const stale = task.finishVerification(passed(['test', 'build']), { revision: original.revision });
  assert.equal(stale.accepted, false);
  assert.equal(stale.stale, true);
  assert.equal(task.canComplete().complete, false);
  task.beginVerification(checks);
  task.finishVerification(passed(['test', 'build']));
  assert.equal(task.canComplete().verified, true);
  task.recordMutation({ tool: 'delete_file', paths: ['unused.js'] });
  assert.equal(task.canComplete().complete, false);
});

test('failed test output reaches bounded repair feedback and cannot be reset with meaningless new revisions', () => {
  const task = state();
  const failure = { status: 'failed', checks: [{ id: 'test', status: 'failed', exitCode: 1, stdout: 'expected 2, got 3', stderr: 'AssertionError at app.test.js:9' }] };
  for (let attempt = 1; attempt <= 3; attempt++) {
    task.recordMutation({ tool: 'write_file', paths: ['src/app.js'] });
    task.beginVerification([checks[0]]);
    const result = task.finishVerification(failure);
    assert.match(result.feedback, /expected 2, got 3/);
    assert.match(result.feedback, /AssertionError at app.test.js:9/);
    assert.equal(result.retry, attempt < 3);
    assert.equal(result.stop, attempt === 3);
  }
  assert.equal(task.canComplete().complete, false);
});

test('tool failures ignore transport IDs and parameter ordering while suggesting a real recovery action', () => {
  const task = state();
  const one = { tool: 'search_replace', params: { path: 'app.js', search: 'old', replace: 'new' }, nativeParentId: 'old', nativeToolCallId: 'call-1' };
  const two = { tool: 'search_replace', params: { replace: 'new', search: 'old', path: 'app.js' }, nativeParentId: 'new', nativeToolCallId: 'call-2' };
  const first = task.recordToolFailure(one, new Error('Texto no encontrado en app.js'));
  const second = task.recordToolFailure(two, new Error('Texto no encontrado en app.js'));
  const third = task.recordToolFailure(two, new Error('Texto no encontrado en app.js'));
  assert.equal(first.fingerprint, second.fingerprint);
  assert.equal(first.kind, 'stale_context');
  assert.match(first.feedback, /Vuelve a leer/);
  assert.equal(second.retry, true);
  assert.equal(third.stop, true);
  task.recordMutation({ tool: 'write_file', paths: ['app.js'] });
  assert.equal(task.recordToolFailure(two, new Error('Texto no encontrado en app.js')).attempts, 1);
});

test('cancelled tools and checks never start an automatic repair loop', () => {
  const task = state();
  const result = task.recordToolFailure({ tool: 'delete_file', params: { path: 'a.js' } }, new Error('Cancelado por el usuario'));
  assert.equal(result.cancelled, true);
  assert.equal(result.retry, false);
  assert.equal(task.snapshot().toolFailures.length, 0);
  task.beginVerification([checks[0]]);
  const verification = task.finishVerification({ status: 'cancelled' });
  assert.equal(verification.status, 'cancelled');
  assert.equal(verification.retry, false);
  assert.equal(task.canComplete().complete, false);
});

test('projects without available checks can finish explicitly unverified without fabricated passing tests', () => {
  const task = state();
  task.updatePlan([{ title: 'Edit page', status: 'completed' }, { title: 'Verify page', status: 'pending', kind: 'verification' }]);
  task.recordMutation({ tool: 'write_file', paths: ['index.html'] });
  task.beginVerification([]);
  const result = task.finishVerification({ status: 'unavailable', reason: 'No package scripts or supported syntax checks.' });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.verified, false);
  assert.equal(task.canComplete().complete, true);
  assert.equal(task.canComplete().verified, false);
  assert.match(task.canComplete().reason, /No package scripts/);
  assert.equal(task.plan.at(-1).status, 'blocked');
});

test('a passing syntax check cannot mask unavailable planned tests, but the task may finish explicitly unverified', () => {
  const task = state();
  task.updatePlan([{ title: 'Edit code', status: 'completed' }, { title: 'Verify code', status: 'pending', kind: 'verification' }]);
  task.recordMutation({ tool: 'write_file', paths: ['src/app.js'] });
  task.beginVerification([{ id: 'test', label: 'Tests' }, { id: 'syntax', label: 'JavaScript syntax' }]);
  const result = task.finishVerification({ status: 'unavailable', reason: 'Test dependencies are not installed.', checks: [
    { id: 'test', status: 'unavailable', exitCode: null, reason: 'Test dependencies are not installed.' },
    { id: 'syntax', status: 'passed', exitCode: 0, stdout: 'Syntax valid' },
  ] });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.verified, false);
  assert.equal(result.retry, false);
  assert.equal(result.stop, false);
  assert.deepEqual(task.verification.checks.map(check => check.status), ['unavailable', 'passed']);
  assert.equal(task.verification.checks[0].exitCode, null);
  assert.match(task.verification.checks[0].reason, /dependencies/);
  assert.equal(task.verification.checks[1].stdout, 'Syntax valid');
  assert.equal(task.canComplete().complete, true);
  assert.equal(task.canComplete().verified, false);
  assert.match(task.canComplete().reason, /dependencies/);
  assert.equal(task.plan.at(-1).status, 'blocked');
});

test('overall unavailable remains unverified even when every supplied check passed', () => {
  const task = state();
  task.recordMutation({ tool: 'write_file', paths: ['src/app.js'] });
  task.beginVerification([{ id: 'syntax', label: 'Syntax' }]);
  const result = task.finishVerification({ status: 'unavailable', reason: 'The required project build could not be selected.', checks: [{ id: 'syntax', status: 'passed', exitCode: 0 }] });
  assert.equal(result.status, 'unavailable');
  assert.equal(task.verification.checks[0].status, 'passed');
  assert.equal(task.canComplete().complete, true);
  assert.equal(task.canComplete().verified, false);
});

test('unavailable checks never hide an actual failure or make it complete', () => {
  const task = state();
  task.recordMutation({ tool: 'write_file', paths: ['src/app.js'] });
  task.beginVerification(checks);
  const result = task.finishVerification({ status: 'unavailable', checks: [
    { id: 'test', status: 'failed', exitCode: 1, stderr: 'Assertion failed' },
    { id: 'build', status: 'unavailable', exitCode: null, reason: 'Build dependencies absent' },
  ] });
  assert.equal(result.status, 'failed');
  assert.equal(result.retry, true);
  assert.equal(task.canComplete().complete, false);
  assert.match(result.feedback, /Assertion failed/);
  assert.match(result.feedback, /Build dependencies absent/);
});

test('serializable saved tasks restore facts but never resume a running check or invent results', () => {
  const task = state();
  task.updatePlan([{ id: 'inspect', title: 'Inspect files', status: 'completed' }, { id: 'verify', title: 'Run tests', kind: 'verification', status: 'in_progress' }]);
  task.recordMutation({ tool: 'create_file', paths: ['new.js'] });
  task.beginVerification([checks[0]]);
  const saved = JSON.parse(JSON.stringify(task));
  const loaded = createTaskState({ saved, now: () => 5678 });
  assert.equal(loaded.revision, 1);
  assert.equal(loaded.verification.status, 'interrupted');
  assert.equal(loaded.plan[0].id, 'inspect');
  assert.equal(loaded.canComplete().complete, false);
  const snapshot = loaded.snapshot();
  snapshot.plan[0].title = 'mutated outside';
  assert.equal(loaded.plan[0].title, 'Inspect files');
  loaded.beginVerification([checks[0]]);
  loaded.finishVerification(passed(['test']));
  const verified = createTaskState({ saved: JSON.parse(JSON.stringify(loaded)) });
  assert.equal(verified.canComplete().verified, true);
  const noRetry = state({ maxRecoveryAttempts: 0 });
  const reloadedNoRetry = createTaskState({ saved: JSON.parse(JSON.stringify(noRetry)) });
  assert.equal(reloadedNoRetry.recordToolFailure({ tool: 'read_file', params: { path: 'absent.js' } }, new Error('No such file')).stop, true);
});
