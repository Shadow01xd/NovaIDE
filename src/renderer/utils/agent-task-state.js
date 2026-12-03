// Serializable facts for one user turn. This module performs no I/O and never
// executes a saved task when a conversation is reopened.
const taskPlanStatuses = new Set(['pending', 'in_progress', 'completed', 'blocked']);
const taskClone = value => JSON.parse(JSON.stringify(value));
const taskText = value => typeof value === 'string' ? value : '';
const taskCanonical = value => {
  if (Array.isArray(value)) return value.map(taskCanonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, taskCanonical(value[key])]));
  return value;
};
const taskHash = value => {
  const text = JSON.stringify(taskCanonical(value));
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
  return (hash >>> 0).toString(16);
};

function taskFailureKind(error) {
  const message = (taskText(error?.message) || taskText(error?.error) || taskText(error)).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const code = taskText(error?.code).toUpperCase();
  if (error?.name === 'AbortError' || code === 'ABORT_ERR' || /cancelad[oa]|cancelled|canceled|denied by user|rechazad[oa] por el usuario/.test(message)) return 'cancelled';
  if (/antes de modificar.*read_file|read.*before.*edit|primero.*leer|missing.*read|le[ei]do.*turno/.test(message)) return 'read_required';
  if (code === 'ENOENT' || /no such file|not found|no existe|texto no encontrado/.test(message)) return /texto|text|search|reemplaz/.test(message) ? 'stale_context' : 'missing_path';
  if (/cambio desde|cambi[oó].*lectura|stale|context.*(?:match|coincid)|diff.*fall|patch.*fail/.test(message)) return 'stale_context';
  if (/parametro|argument|schema|herramienta desconocida|herramienta.*no existe|unknown.*tool|invalid.*tool/.test(message)) return 'invalid_arguments';
  if (/contenido.*no cambio|no.op|same.*content|identical.*write/.test(message)) return 'no_change';
  return 'execution_failed';
}

function taskRecoveryAdvice(kind, call, message) {
  const file = call?.params?.path || call?.params?.source || '';
  const location = file ? ' Archivo: ' + file + '.' : '';
  const advice = {
    read_required: 'Lee el archivo con read_file en este turno antes de editarlo; conserva su contenido existente.',
    stale_context: 'Vuelve a leer el contenido actual y usa search_replace con texto exacto o corrige el contexto del parche. No repitas la misma edición fallida.',
    missing_path: 'Explora el directorio con list_files y corrige la ruta. Una lectura fallida no significa que el proyecto esté vacío.',
    invalid_arguments: 'Corrige el nombre y los parámetros según el esquema de la herramienta; no intercambies argumentos entre herramientas.',
    no_change: 'El archivo no cambió. Usa un reemplazo exacto que aplique la petición; no repitas la misma escritura completa.',
    execution_failed: call?.tool === 'run_command'
      ? 'Revisa el código de salida, stdout y stderr reales; corrige la causa y vuelve a verificar después de la reparación.'
      : 'Revisa el error y corrige su causa antes de elegir otra acción. No afirmes éxito ni recrees el proyecto.',
    cancelled: 'La acción fue cancelada. No la repitas sin una nueva indicación del usuario.',
  }[kind];
  return (advice || '') + location + (message ? '\nError observado: ' + message.slice(0, 2000) : '');
}

export class AgentTaskState {
  constructor({ request = '', workspace = '', maxRecoveryAttempts, saved, now = Date.now } = {}) {
    this._now = now;
    const previous = saved && typeof saved === 'object' ? taskClone(saved) : {};
    const revision = Number.isSafeInteger(previous.revision) && previous.revision >= 0 ? previous.revision : 0;
    const recoveryLimit = maxRecoveryAttempts ?? previous.maxRecoveryAttempts ?? 2;
    this._data = {
      version: 1, request: taskText(request) || taskText(previous.request), workspace: taskText(workspace) || taskText(previous.workspace),
      revision, plan: [], planVersion: Number.isSafeInteger(previous.planVersion) ? previous.planVersion : 0,
      planExplanation: taskText(previous.planExplanation), nextStepId: Number.isSafeInteger(previous.nextStepId) ? previous.nextStepId : 1,
      maxRecoveryAttempts: Number.isInteger(recoveryLimit) && recoveryLimit >= 0 && recoveryLimit <= 10 ? recoveryLimit : 2,
      mutations: Array.isArray(previous.mutations) ? previous.mutations.slice(-50) : [],
      toolFailures: Array.isArray(previous.toolFailures) ? previous.toolFailures.slice(-50) : [],
      recovery: { verificationFailures: Math.max(0, Number(previous.recovery?.verificationFailures) || 0) },
      verification: previous.verification && typeof previous.verification === 'object' ? previous.verification : { status: 'pending', revision, checks: [] },
      updatedAt: this._now(),
    };
    const verification = this._data.verification;
    verification.checks = Array.isArray(verification.checks) ? verification.checks : [];
    if (verification.status === 'running') verification.status = 'interrupted';
    if (verification.status === 'passed' && (verification.revision !== revision || !verification.checks.length || !verification.checks.every(check => check.status === 'passed' && check.exitCode === 0))) verification.status = 'pending';
    if (Array.isArray(previous.plan) && previous.plan.length) this._data.plan = this._normalizePlan(previous.plan, true);
  }

  get revision() { return this._data.revision; }
  get plan() { return taskClone(this._data.plan); }
  get verification() { return taskClone(this._data.verification); }
  snapshot() { return taskClone(this._data); }
  toJSON() { return this.snapshot(); }

  _normalizePlan(steps, restoring = false) {
    if (!Array.isArray(steps) || !steps.length || steps.length > 10) throw new Error('El plan necesita entre 1 y 10 pasos.');
    const ids = new Set();
    let active = 0;
    const normalized = steps.map(step => {
      if (!step || typeof step !== 'object' || !taskText(step.title).trim() || step.title.trim().length > 200) throw new Error('Cada paso necesita un título de hasta 200 caracteres.');
      if (!taskPlanStatuses.has(step.status)) throw new Error('Estado de paso inválido: ' + step.status);
      const old = this._data.plan.find(previous => step.id ? previous.id === step.id : previous.title === step.title.trim());
      const id = step.id || old?.id || 'step-' + this._data.nextStepId++;
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id) || ids.has(id)) throw new Error('Los identificadores del plan deben ser únicos y estables.');
      ids.add(id);
      const kind = step.kind || old?.kind || 'work';
      if (!['work', 'verification'].includes(kind)) throw new Error('Tipo de paso inválido: ' + kind);
      if (old?.kind === 'verification' && kind !== 'verification') throw new Error('Un paso de verificación no puede convertirse en trabajo para omitir sus comprobaciones.');
      let status = step.status;
      if (kind === 'verification' && status === 'completed' && !this._verified()) {
        if (!restoring) throw new Error('La verificación solo puede completarse con comprobaciones reales aprobadas para los cambios actuales.');
        status = 'pending';
      }
      if (status === 'in_progress' && ++active > 1) throw new Error('Solo un paso puede estar en curso.');
      return { id, title: step.title.trim(), status, kind };
    });
    return normalized;
  }

  updatePlan(steps, explanation = '') {
    const nextStepId = this._data.nextStepId;
    try { this._data.plan = this._normalizePlan(steps); }
    catch (error) { this._data.nextStepId = nextStepId; throw error; }
    this._data.planVersion++;
    this._data.planExplanation = taskText(explanation).slice(0, 2000);
    this._data.updatedAt = this._now();
    return this.snapshot();
  }

  recordMutation({ tool = '', paths = [] } = {}) {
    this._data.revision++;
    const normalizedPaths = (Array.isArray(paths) ? paths : [paths]).map(path => typeof path === 'string' ? path : path?.path).filter(path => typeof path === 'string');
    this._data.mutations.push({ revision: this.revision, tool: taskText(tool), paths: [...new Set(normalizedPaths)], timestamp: this._now() });
    this._data.mutations = this._data.mutations.slice(-50);
    this._data.verification = { ...this._data.verification, status: 'pending', invalidatedByRevision: this.revision };
    for (const step of this._data.plan) if (step.kind === 'verification') step.status = 'pending';
    this._data.updatedAt = this._now();
    return this.snapshot();
  }

  recordToolFailure(call, error, { cancelled = false } = {}) {
    const kind = cancelled ? 'cancelled' : taskFailureKind(error);
    const message = taskText(error?.message) || taskText(error?.error) || taskText(error);
    const feedback = taskRecoveryAdvice(kind, call, message);
    if (kind === 'cancelled') return { cancelled: true, retry: false, stop: false, attempts: 0, remaining: 0, feedback };
    const fingerprint = taskHash({ tool: call?.tool || call?.name || '', params: call?.params || call?.arguments || {}, kind });
    let failure = this._data.toolFailures.find(item => item.fingerprint === fingerprint && item.revision === this.revision);
    if (!failure) {
      failure = { fingerprint, revision: this.revision, tool: taskText(call?.tool || call?.name), kind, attempts: 0 };
      this._data.toolFailures.push(failure);
      this._data.toolFailures = this._data.toolFailures.slice(-50);
    }
    failure.attempts++;
    failure.message = message.slice(0, 2000);
    failure.feedback = feedback;
    failure.timestamp = this._now();
    const retry = failure.attempts <= this._data.maxRecoveryAttempts;
    this._data.updatedAt = this._now();
    return { fingerprint, kind, attempts: failure.attempts, remaining: Math.max(0, this._data.maxRecoveryAttempts - failure.attempts + 1), retry, stop: !retry,
      feedback: (retry ? '' : 'Se alcanzó el límite de recuperación para esta acción fallida. No sigas repitiéndola.\n') + feedback };
  }

  beginVerification(checks) {
    if (!Array.isArray(checks) || checks.length > 20) throw new Error('Lista de comprobaciones inválida.');
    const ids = new Set();
    const selected = checks.map(check => {
      if (!check || typeof check.id !== 'string' || !check.id || ids.has(check.id)) throw new Error('Cada comprobación necesita un identificador único.');
      ids.add(check.id);
      return { id: check.id, label: taskText(check.label) || check.id, command: taskText(check.command), status: 'pending' };
    });
    this._data.verification = { status: selected.length ? 'running' : 'unavailable', revision: this.revision, checks: selected, startedAt: this._now() };
    if (!selected.length) this._data.verification.reason = 'No hay comprobaciones automáticas disponibles para este proyecto.';
    this._data.updatedAt = this._now();
    return this.verification;
  }

  finishVerification(result = {}, { revision = result.revision ?? this._data.verification.revision } = {}) {
    if (revision !== this.revision || revision !== this._data.verification.revision) return { accepted: false, stale: true, status: this._data.verification.status, retry: false, stop: false, feedback: 'Los archivos cambiaron durante la verificación; sus resultados ya no validan el estado actual.' };
    const expected = this._data.verification.checks;
    const supplied = Array.isArray(result.checks) ? result.checks : Array.isArray(result.results) ? result.results : [];
    const cancelled = ['cancelled', 'canceled', 'interrupted'].includes(result.status);
    const unavailable = result.status === 'unavailable' || supplied.some(row => row.status === 'unavailable' && expected.some(check => check.id === row.id));
    const checks = expected.map(check => {
      const row = supplied.find(item => item.id === check.id);
      const passed = row && row.status === 'passed' && row.exitCode === 0;
      const missing = row?.status === 'unavailable' || (!row && result.status === 'unavailable');
      return { ...check, status: cancelled ? 'cancelled' : passed ? 'passed' : missing ? 'unavailable' : 'failed', exitCode: missing ? null : Number.isInteger(row?.exitCode) ? row.exitCode : null,
        stdout: taskText(row?.stdout).slice(-12000), stderr: taskText(row?.stderr).slice(-12000),
        reason: taskText(row?.reason) || (missing ? taskText(result.reason) || 'Esta comprobación no está disponible.' : ''),
        error: taskText(row?.error) || (!row && !missing ? 'No se recibió el resultado de esta comprobación.' : '') };
    });
    const failed = result.status === 'failed' || checks.some(check => check.status === 'failed');
    const passed = !cancelled && !failed && !unavailable && checks.length > 0 && checks.every(check => check.status === 'passed');
    const status = cancelled ? 'cancelled' : failed ? 'failed' : passed ? 'passed' : unavailable ? 'unavailable' : 'failed';
    const reason = taskText(result.reason) || taskText(result.message) || checks.filter(check => check.status === 'unavailable').map(check => check.label + ': ' + check.reason).join(' ');
    this._data.verification = { ...this._data.verification, status, checks, completedAt: this._now(), reason };
    if (passed) {
      for (const step of this._data.plan) if (step.kind === 'verification') step.status = 'completed';
    } else if (status === 'cancelled' || status === 'unavailable') {
      for (const step of this._data.plan) if (step.kind === 'verification') step.status = 'blocked';
    }
    if (status === 'failed') this._data.recovery.verificationFailures++;
    const attempts = this._data.recovery.verificationFailures;
    const retry = status === 'failed' && attempts <= this._data.maxRecoveryAttempts;
    const failures = checks.filter(check => check.status !== 'passed').map(check => `${check.label}: exitCode=${check.exitCode ?? 'sin resultado'}\n${check.error || check.reason || ''}\nstdout:\n${check.stdout}\nstderr:\n${check.stderr}`).join('\n\n');
    const feedback = passed ? 'Las comprobaciones seleccionadas aprobaron para la revisión actual.' : cancelled ? 'La verificación fue cancelada; no se reintenta automáticamente.' : status === 'unavailable' ? 'No se pudo verificar completamente: ' + (this._data.verification.reason || 'hay comprobaciones no disponibles.')
      : (retry ? 'La verificación falló. Corrige la causa usando esta salida real y vuelve a verificar después de editar.' : 'La verificación sigue fallando y se agotaron los reintentos de reparación. Conserva los errores observados y no afirmes que la tarea está verificada.') + '\n\n' + failures;
    this._data.updatedAt = this._now();
    return { accepted: true, status, verified: passed, attempts, retry, stop: status === 'failed' && !retry, feedback, checks: taskClone(checks) };
  }

  _verified() {
    const verification = this._data.verification;
    return verification.status === 'passed' && verification.revision === this.revision && verification.checks.length > 0 && verification.checks.every(check => check.status === 'passed' && check.exitCode === 0);
  }

  canComplete() {
    const pendingSteps = this._data.plan.filter(step => step.kind !== 'verification' && step.status !== 'completed').map(step => step.id);
    if (pendingSteps.length) return { complete: false, verified: false, reason: 'El plan tiene pasos pendientes o bloqueados.', pendingSteps };
    if (this._verified()) return { complete: true, verified: true, reason: 'Verificación aprobada para los cambios actuales.', pendingSteps: [] };
    const verification = this._data.verification;
    if (verification.status === 'unavailable' && verification.revision === this.revision && verification.checks.every(check => check.status === 'unavailable' || (check.status === 'passed' && check.exitCode === 0))) return { complete: true, verified: false, reason: verification.reason || 'Hay comprobaciones automáticas no disponibles.', pendingSteps: [] };
    if (!this.revision && !verification.checks.length && verification.status === 'pending' && !this._data.plan.some(step => step.kind === 'verification')) return { complete: true, verified: false, reason: 'Este turno no modificó archivos.', pendingSteps: [] };
    return { complete: false, verified: false, reason: verification.status === 'failed' ? 'Hay comprobaciones fallidas.' : 'La revisión actual aún no tiene una verificación completa.', pendingSteps: [] };
  }
}

export function createTaskState(options) { return new AgentTaskState(options); }
