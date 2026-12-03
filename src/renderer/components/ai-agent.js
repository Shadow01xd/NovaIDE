// src/renderer/components/ai-agent.js
// Nova AI Agent — rewrite completo
// Soporta: Ollama (local) + DeepSeek API + Groq API con streaming real
// Features: ReAct loop, tool calls, historial, Monaco integration, AbortController

// ============================================================================
// UTILIDADES
// ============================================================================

import { escapeHtml, renderMarkdown } from "../utils/markdown.js";
import { estimateTokens } from "../utils/token-counter.js";
import { MemoryManager } from "../utils/memory-manager.js";
import { checkpointManager } from "../utils/checkpoint-manager.js";
import { AGENT_TOOLS, AGENT_EXECUTION_TOOLS, validateToolArguments, isEditRequest, extractDirectFileEdits } from "../utils/agent-tool-protocol.js";
import { streamOllamaAgent } from "../utils/ollama-agent-stream.js";
import { describeEditEvidence, assessRequestedEdits } from "../utils/edit-evidence.js";
import { createTaskState } from "../utils/agent-task-state.js";
import { icon } from "../utils/icons.js";
import { createFrameBatcher } from "../utils/frame-batcher.js";
import { setSurfaceVisible, isSurfaceVisible, transitionSurfaceGroup, removeSurface } from "../utils/surface-motion.js";

const generateId = () => Math.random().toString(36).substring(2, 11);

const formatDate = (d) => {
  const now = new Date(),
    date = new Date(d);
  if (now.toDateString() === date.toDateString())
    return date.toLocaleTimeString("es-ES", {
      hour: "2-digit",
      minute: "2-digit",
    });
  return date.toLocaleDateString("es-ES", { day: "numeric", month: "short" });
};

const DANGEROUS_COMMAND_PATTERNS = [
  /\brm\b/i,
  /\brmdir\b/i,
  /\bdel\b/i,
  /\bformat\b/i,
  /\bmkfs\b/i,
  /\bgit\s+reset\b/i,
  /\bgit\s+clean\b/i,
  /\bnpm\s+publish\b/i,
  /\byarn\s+publish\b/i,
  /\bpnpm\s+publish\b/i,
  /\bcurl\b/i,
  /\bwget\b/i,
  /\binvoke-webrequest\b/i,
  /\birm\b/i,
  /\biex\b/i,
];

function isPathInside(basePath, targetPath) {
  if (!basePath || !targetPath) return false;
  const normalize = (value) =>
    String(value).replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  const base = normalize(basePath);
  const target = normalize(targetPath);
  return target === base || target.startsWith(base + "\\");
}

function hasDangerousCommand(command = "") {
  return DANGEROUS_COMMAND_PATTERNS.some((pattern) => pattern.test(command));
}

// renderMarkdown is now imported from ../utils/markdown.js

// ============================================================================
// CLASE PRINCIPAL
// ============================================================================

export class AIAgent {
  constructor({ container, state }) {
    this.container = container;
    this.state = state;

    this.messages = [];
    this.activeTab = "agent";
    this.activeModel = state.aiModel || "deepseek-coder";
    this.provider = localStorage.getItem("ide_provider") || "ollama";
    this.deepseekApiKey = (
      localStorage.getItem("ide_deepseek_key") || ""
    ).trim();
    this.groqApiKey = (localStorage.getItem("ide_groq_key") || "").trim();
    this.activeConversation = null;
    this.isStreaming = false;
    this.pendingContext = null;
    this.ollamaModels = [];
    this.reqCounter = 0;
    this.abortController = null;
    // Confirmación solo para delete_file (no para write/create)
    this.confirmDelete = true;
    this.confirmCommands = true;
    this.fileLocks = new Map(); // path -> Promise (cola de operaciones)
    this.mode = localStorage.getItem("ide_agent_mode") || "simple"; // "simple" | "planner"
    this.lastToolCallsHash = null;
    this.repetitionCount = 0;
    this.projectType = null; // Will be auto-detected
    this._streamIteration = 0;
    this._activeTurn = null;
    this._readFiles = new Map();
    this._conversationSaveQueue = Promise.resolve();
    this._workspaceGeneration = 0;
    this._conversationWorkspace = state.currentFolder || null;

    this.conversations = this.loadConversations();
  }

  // ==========================================================================
  // MOUNT / RENDER
  // ==========================================================================

  mount() {
    this.render();
    this.attachEventListeners();
    this.updateUIState(); // garantizar estado inicial correcto
    this.loadModelList();
    this._sessionReady = this.loadSession();
    this._sessionReady.catch(error => this.showStatus(error.message, "error"));
    this._workspaceUnsubscribe = this.state.on("projectFolderChanged", () => {
      this._sessionReady = this.changeWorkspace();
      this._sessionReady.catch(error => this.showStatus(error.message, "error"));
    });
    window.addEventListener("beforeunload", () => {
      void this.saveConversation().catch(error => console.error("[Nova AI] Persistencia:", error));
      this._workspaceUnsubscribe?.();
    }, { once: true });
    return this;
  }

  async ensureCheckpointStoreReady() {
    const workspace = this.state.currentFolder || null;
    if (window.api.agentSetWorkspace) {
      const result = await window.api.agentSetWorkspace(workspace);
      if (!result?.success) throw new Error(result?.error || "No se pudo abrir el proyecto para el agente.");
    }
    await checkpointManager.setWorkspace(workspace);
  }

  async changeWorkspace() {
    await this._restoreFinished;
    const generation = ++this._workspaceGeneration;
    this.stopGeneration();
    await Promise.allSettled([...(this._inFlightTools || [])]);
    await this.saveConversation();
    await (this._conversationSaveQueue || Promise.resolve());
    if (generation !== this._workspaceGeneration) return;
    this._activeTurn = null;
    this._currentCheckpointId = null;
    this._readFiles = new Map();
    this.projectType = null;
    this.messages = [];
    this.conversations = [];
    this.activeConversation = null;
    this._conversationWorkspace = this.state.currentFolder || null;
    await this.loadSession(generation);
    if (generation !== this._workspaceGeneration) return;
    this.renderMessages();
    const list = this.container.querySelector("#ai-history-list");
    if (list) list.innerHTML = this.renderHistoryList();
  }

  rememberRead(filePath, content, partial = false) {
    this._readFiles ||= new Map();
    const key = String(filePath).replace(/\\/g, "/").toLowerCase();
    this._readFiles.set(key, { content, partial, turn: this._activeTurn?.userMessageId });
  }

  async prepareProjectContext() {
    if (!this.state.currentFolder) return;
    const result = await window.api.agentGetProjectStructure(this.state.currentFolder, 3);
    if (!result?.success) throw new Error(result?.error || "No se pudo explorar el proyecto.");
    this._projectContext = this.formatFileTree(result.tree).slice(0, 14000);
    await this.detectProjectType();
  }

  taskForTurn(turn = this._activeTurn) {
    if (!turn) return null;
    if (!turn.taskState) {
      turn.taskState = createTaskState({ request: turn.userRequest || "", workspace: turn.workspace || this.state.currentFolder || "" });
      turn.taskState.updatePlan([
        { id: "inspect", title: "Revisar la estructura del proyecto", status: "completed", kind: "work" },
        { id: "edit", title: "Aplicar los cambios solicitados", status: "in_progress", kind: "work" },
        { id: "verify", title: "Comprobar el resultado", status: "pending", kind: "verification" },
      ]);
      turn.automaticPlan = true;
    }
    return turn.taskState;
  }

  syncTaskState(turn = this._activeTurn) {
    if (!turn?.taskState) return;
    const message = this.messages.find(item => item.id === turn.userMessageId);
    if (!message) return;
    message.task = turn.taskState.snapshot();
    this.renderTaskProgress(message, turn.userMessageEl);
  }

  renderTaskProgress(message, rootEl = null) {
    if (!message?.task || typeof document === "undefined") return;
    const root = rootEl || this.container.querySelector(`.ai-msg--user[data-message-id="${message.id}"]`);
    const bubble = root?.querySelector?.(".ai-msg-bubble");
    if (!bubble?.appendChild) return;
    let panel = bubble.querySelector(".ai-task-progress");
    if (!panel) { panel = document.createElement("details"); panel.className = "ai-task-progress"; panel.open = Boolean(this._activeTurn?.userMessageId === message.id); bubble.appendChild(panel); }
    const labels = { pending: "Pendiente", in_progress: "En curso", completed: "Hecho", blocked: "Pendiente", running: "Verificando", passed: "Comprobado", failed: "Con errores", unavailable: "Sin comprobar", cancelled: "Cancelado", interrupted: "Interrumpido" };
    const verification = message.task.verification || {};
    const status = message.rollbackStatus === "restored" ? "Código restaurado" : message.status === "interrupted" ? "Interrumpido" : labels[verification.status] || "En curso";
    panel.innerHTML = `<summary><span>Plan y comprobaciones</span><span class="ai-task-status" data-status="${escapeHtml(verification.status || "pending")}">${escapeHtml(status)}</span></summary>
      <ol>${(message.task.plan || []).map(step => `<li data-status="${escapeHtml(step.status)}"><span>${escapeHtml(step.title)}</span><span class="ai-task-step-status">${escapeHtml(labels[step.status] || step.status)}</span></li>`).join("")}</ol>
      ${(verification.checks || []).map(check => `<details class="ai-task-check"><summary><span>${escapeHtml(check.label || check.id)}</span><span>${escapeHtml(labels[check.status] || check.status)}</span></summary><code>${escapeHtml(check.command || "")}</code>${check.stdout || check.stderr || check.error ? `<pre>${escapeHtml([check.stdout, check.stderr, check.error].filter(Boolean).join("\n").slice(-6000))}</pre>` : ""}</details>`).join("")}
      ${verification.reason ? `<p class="ai-task-reason">${escapeHtml(verification.reason)}</p>` : ""}`;
  }

  async verifyTurn(turn, signal) {
    this._inFlightTools ||= new Set();
    const pending = this.performTurnVerification(turn, signal);
    this._inFlightTools.add(pending);
    try { return await pending; }
    finally { this._inFlightTools.delete(pending); }
  }

  async performTurnVerification(turn, signal) {
    const task = this.taskForTurn(turn);
    const current = () => this._activeTurn === turn && !signal?.aborted;
    if (!current()) return { status: "cancelled", retry: false };
    if (task.verification.status === "passed" && task.verification.revision === task.revision) return { status: "passed", retry: false, verified: true };
    if (["unavailable", "cancelled"].includes(task.verification.status) && task.verification.revision === task.revision) return { status: task.verification.status, retry: false };
    if (turn.automaticPlan) task.updatePlan(task.plan.map(step => step.kind === "work" ? { ...step, status: "completed" } : step));
    const changedPaths = [...(turn.appliedPaths || [])];
    let inspection;
    try {
      inspection = window.api.agentInspectVerification ? await window.api.agentInspectVerification({ changedPaths }) : { checks: [], unavailableReasons: ["La verificación automática no está disponible en esta versión."] };
    } catch (error) {
      task.beginVerification([{ id: "project-configuration", label: "Revisar configuración del proyecto", command: "" }]);
      const outcome = task.finishVerification({ status: "failed", checks: [{ id: "project-configuration", status: "failed", error: error.message }] });
      this.syncTaskState(turn);
      return outcome;
    }
    if (!current()) return { status: "cancelled", retry: false };
    const plannedChecks = inspection.checks || [];
    const checks = plannedChecks.filter(check => check.status === "available");
    const unavailable = reason => {
      task.beginVerification(plannedChecks);
      const result = task.finishVerification({ status: "unavailable", reason, checks: plannedChecks.map(check => ({ ...check, status: "unavailable", reason })) });
      this.syncTaskState(turn);
      return result;
    };
    if (!checks.length) return unavailable((inspection.unavailableReasons || []).join(" ") || "No hay comprobaciones automáticas disponibles para estos archivos.");
    if (this.confirmCommands) {
      const accepted = await this.requestConfirmation("run_command", { command: checks.map(check => check.command).join("\n"), cwd: turn.workspace }, "Comprobar los cambios del proyecto:\n" + checks.map(check => check.command).join("\n"));
      if (!current()) return { status: "cancelled", retry: false };
      if (!accepted) return unavailable("No se ejecutaron las comprobaciones porque no se autorizó su ejecución.");
    }
    const paths = [{ path: turn.workspace, type: "directory", exclude: inspection.snapshotExclusions || [".git", "node_modules", ".venv", "venv"] }];
    let checkpointId;
    try { checkpointId = await this.prepareCheckpoint("run_command", { command: checks.map(check => check.command).join("; ") }, paths); }
    catch (error) { return unavailable("No se ejecutó la verificación porque no se pudo guardar una versión anterior del proyecto: " + error.message); }
    let result;
    task.beginVerification(plannedChecks);
    turn.phase = "verification";
    try {
      this.syncTaskState(turn);
      this.updateUIState();
      await this.saveConversation();
      if (!current()) result = { status: "cancelled", reason: "La tarea se detuvo antes de ejecutar las comprobaciones." };
      else {
        const reqId = "verify_" + generateId();
        turn.verificationRequest = reqId;
        result = await window.api.agentVerifyWorkspace({ reqId, changedPaths, checkIds: plannedChecks.map(check => check.id) });
      }
    }
    catch (error) { result = { status: signal?.aborted ? "cancelled" : "failed", checks: checks.map(check => ({ id: check.id, status: "failed", error: error.message })) }; }
    finally {
      turn.verificationRequest = null;
      turn.phase = "editing";
      try { await checkpointManager.captureAfter(checkpointId, paths); }
      catch (error) { result = { status: "failed", checks: checks.map(check => ({ id: check.id, status: "failed", error: "No se pudo registrar el resultado de la comprobación: " + error.message })) }; }
    }
    const outcome = task.finishVerification(result);
    this.syncTaskState(turn);
    if (current()) {
      this.updateUIState();
      await this.saveConversation();
    }
    return outcome;
  }

  render() {
    this.container.innerHTML = `
      <div class="ai-agent-container">

        <div class="ai-agent-header">
          <div class="ai-tabs" role="group" aria-label="Vistas del asistente">
            <button class="ai-tab ${this.activeTab === "agent" ? "active" : ""}" aria-pressed="${this.activeTab === "agent"}" data-tab="agent">${icon('sparkles', 14)}Agente</button>
            <button class="ai-tab ${this.activeTab === "history" ? "active" : ""}" aria-pressed="${this.activeTab === "history"}" data-tab="history">Historial</button>
          </div>
          <div class="ai-header-actions">
            <button class="ai-btn-icon" id="ai-btn-new-chat" title="Nueva conversación" aria-label="Nueva conversación">${icon('plus')}</button>
            <button class="ai-btn-icon" id="ai-btn-settings" title="Configuración del asistente" aria-label="Configuración del asistente" aria-expanded="false" aria-controls="ai-settings-panel">${icon('sliders')}</button>
          </div>
        </div>
        <div class="ai-model-toolbar">
          <div class="ai-mode-toggle" id="ai-mode-toggle" role="group" aria-label="Modo del agente">
            <button class="ai-mode-btn ${this.mode === "simple" ? "active" : ""}" aria-pressed="${this.mode === "simple"}" data-mode="simple" title="Modo Simple — responde directo">Simple</button>
            <button class="ai-mode-btn ${this.mode === "planner" ? "active" : ""}" aria-pressed="${this.mode === "planner"}" data-mode="planner" title="Modo Planificador — crea un plan y ejecuta fase por fase">Plan</button>
          </div>
          <button class="ai-model-badge" id="ai-model-badge" title="Cambiar modelo" aria-label="Cambiar modelo">${escapeHtml(this.activeModel)}</button>
          <span class="ai-token-count" id="ai-token-count" title="Tokens aproximados en el contexto actual">0 tokens</span>
        </div>

        <!-- SETTINGS PANEL -->
        <div class="ai-settings-popover" id="ai-settings-panel" popover="manual" style="display:none" aria-label="Configuración del asistente">
          <div class="ai-settings-group">
            <label for="ai-provider-select">Proveedor</label>
            <select id="ai-provider-select" class="ai-select">
              <option value="ollama"   ${this.provider === "ollama" ? "selected" : ""}>Ollama (Local)</option>
              <option value="deepseek" ${this.provider === "deepseek" ? "selected" : ""}>DeepSeek API</option>
              <option value="groq"     ${this.provider === "groq" ? "selected" : ""}>Groq API</option>
            </select>
          </div>
          <div class="ai-settings-group">
            <label for="ai-model-select">Modelo</label>
            <select id="ai-model-select" class="ai-select"><option>Cargando...</option></select>
          </div>
          <div class="ai-settings-group">
            <label for="ai-max-iter-input">Límite de pasos</label>
            <input type="number" id="ai-max-iter-input" class="ai-input" min="5" max="100" value="${this.state.settings?.maxIterations || 25}">
          </div>
          <div class="ai-settings-group" id="ai-apikey-group" style="display:${this.provider === "deepseek" ? "block" : "none"}">
            <label for="ai-apikey-input">API Key DeepSeek</label>
            <input type="password" id="ai-apikey-input" class="ai-input" value="${escapeHtml(this.deepseekApiKey)}" placeholder="sk-...">
          </div>
          <div class="ai-settings-group" id="ai-groqkey-group" style="display:${this.provider === "groq" ? "block" : "none"}">
            <label for="ai-groqkey-input">API Key Groq</label>
            <input type="password" id="ai-groqkey-input" class="ai-input" value="${escapeHtml(this.groqApiKey)}" placeholder="gsk_...">
          </div>
          <div class="ai-settings-group">
            <label class="ai-checkbox-label">
              <input type="checkbox" id="ai-confirm-delete" ${this.confirmDelete ? "checked" : ""}>
              Confirmar antes de eliminar archivos
            </label>
          </div>
          <div class="ai-settings-group">
            <label class="ai-checkbox-label">
              <input type="checkbox" id="ai-confirm-commands" ${this.confirmCommands ? "checked" : ""}>
              Confirmar antes de ejecutar comandos
            </label>
          </div>
        </div>

        <!-- CONTENT -->
        <div class="ai-content-area">
          <div class="ai-chat-view" id="ai-chat-view">
            <div class="ai-messages" id="ai-messages">
              ${this.renderWelcome()}
            </div>
            <div class="ai-plan-progress" id="ai-plan-progress" style="display:none"></div>
          </div>

          <div class="ai-floating-input" id="ai-floating-input">
            <div class="ai-context-bar" id="ai-context-bar" style="display:none">
              <div class="ai-context-chips" id="ai-context-chips"></div>
            </div>
            <div class="ai-input-wrapper">
              <textarea id="ai-input" class="ai-textarea" aria-label="Mensaje para Nova AI" aria-describedby="ai-composer-hint" placeholder="Pregunta, crea o revisa código…" rows="2" maxlength="8000"></textarea>
              <div class="ai-input-actions">
                <button class="ai-btn-icon ai-btn-attach" id="ai-btn-attach" title="Adjuntar contexto" aria-label="Adjuntar contexto" aria-expanded="false">${icon("paperclip")}</button>
                <span class="ai-composer-hint" id="ai-composer-hint">Ctrl + Enter</span>
                <button class="ai-btn-send" id="ai-btn-send" title="Enviar (Ctrl+Enter)" aria-label="Enviar mensaje">${icon('arrowUp')}</button>
                <button class="ai-btn-stop" id="ai-btn-stop" style="display:none" title="Detener generación" aria-label="Detener generación">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1"/></svg>
                </button>
              </div>
            </div>
            <div class="ai-status" id="ai-status" role="status" aria-live="polite"></div>
          </div>

          <div class="ai-history-view" id="ai-history-view" style="display:none">
            <div class="ai-history-header">
              <h3>Conversaciones</h3>
              <button class="ai-btn-secondary" id="ai-btn-clear-history">Limpiar todo</button>
            </div>
            <div class="ai-history-list" id="ai-history-list">${this.renderHistoryList()}</div>
          </div>
        </div>

        <!-- CONTEXT MENU -->
        <div class="ai-context-menu" id="ai-context-menu" popover="manual" style="display:none" aria-label="Adjuntar contexto">
          <button class="ai-context-item" data-context="active-file">${icon('file')}<span>Archivo activo</span></button>
          <button class="ai-context-item" data-context="selection">${icon('code')}<span>Selección actual</span></button>
          <button class="ai-context-item" data-context="project">${icon('folder')}<span>Estructura del proyecto</span></button>
        </div>
      </div>
    `;
  }

  renderWelcome() {
    const projectName = this.state.currentFolder
      ? this.state.currentFolder.split(/[\\/]/).pop()
      : null;
    const suggestions = [
      ['folder', 'Analizar proyecto', 'Analiza la estructura del proyecto y explica cómo está organizado'],
      ['search', 'Buscar y corregir errores', 'Revisa el archivo activo, encuentra bugs y corrígelos'],
      ['code', 'Refactorizar código', 'Refactoriza el código del archivo activo para que sea más limpio, eficiente y siga buenas prácticas'],
      ['flask', 'Generar tests', 'Crea tests unitarios completos para el archivo activo'],
      ['message', 'Explicar código', 'Explica en detalle qué hace este archivo y cada función importante'],
      ['sparkles', 'Optimizar rendimiento', 'Optimiza el rendimiento del código del archivo activo'],
    ];
    return `
      <div class="ai-welcome">
        <div class="ai-welcome-logo" aria-hidden="true">${icon('sparkles', 25)}</div>
        <h2 class="ai-welcome-title">Tu asistente de código</h2>
        <p class="ai-welcome-subtitle">${projectName
          ? `Trabajando en <strong>${escapeHtml(projectName)}</strong>${this.projectType ? ` · ${escapeHtml(this.projectType)}` : ''}`
          : 'Explora tu proyecto y convierte ideas en código con Nova AI.'}</p>
        <div class="ai-suggestions">
          ${suggestions.map(([name, label, prompt]) => `<button class="ai-suggestion-btn" data-prompt="${escapeHtml(prompt)}">${icon(name)}<span>${label}</span>${icon('arrowRight', 13)}</button>`).join('')}
        </div>
        <div class="ai-shortcuts">
          <div class="ai-shortcut"><kbd>Ctrl + L</kbd><span>Enviar selección</span></div>
          <div class="ai-shortcut"><kbd>@</kbd><span>Adjuntar contexto</span></div>
        </div>
      </div>
    `;
  }

  renderHistoryList() {
    if (!this.conversations.length)
      return `<div class="ai-empty-history"><strong>Aquí comienza tu historial</strong><p>Las conversaciones se guardan al trabajar con el asistente.</p></div>`;
    return this.conversations
      .map(
        (c) => `
      <div class="ai-history-item" data-id="${c.id}">
        <div class="ai-history-info">
          <button class="ai-history-title" title="Cargar conversación">${escapeHtml(c.title)}</button>
          <div class="ai-history-meta">
            <span class="ai-history-model">${escapeHtml(c.model)}</span>
            <span class="ai-history-date">${formatDate(c.date)}</span>
            <span class="ai-history-count">${c.messages.length} msgs</span>
          </div>
        </div>
        <div class="ai-history-actions">
          <button class="ai-btn-icon ai-btn-load" title="Cargar conversación" aria-label="Cargar conversación">${icon("folder")}</button>
          <button class="ai-btn-icon ai-btn-delete" title="Eliminar conversación" aria-label="Eliminar conversación">${icon("trash")}</button>
        </div>
      </div>
    `,
      )
      .join("");
  }

  // ==========================================================================
  // EVENT LISTENERS
  // ==========================================================================

  attachEventListeners() {
    // Tabs
    this.container
      .querySelectorAll(".ai-tab")
      .forEach((tab) =>
        tab.addEventListener("click", () => this.switchTab(tab.dataset.tab)),
      );

    // Mode toggle buttons
    this.container
      .querySelector("#ai-mode-toggle")
      ?.addEventListener("click", (e) => {
        const btn = e.target.closest(".ai-mode-btn");
        if (!btn) return;
        const newMode = btn.dataset.mode;
        if (newMode === this.mode) return;
        this.mode = newMode;
        localStorage.setItem("ide_agent_mode", this.mode);
        this.container
          .querySelectorAll(".ai-mode-btn")
          .forEach((b) => {
            const active = b.dataset.mode === this.mode;
            b.classList.toggle("active", active);
            b.setAttribute("aria-pressed", String(active));
          });
        const labels = {
          simple: "Modo Simple",
          planner: "Modo Planificador",
        };
        this.showStatus(labels[this.mode] || this.mode, "info");
      });

    // Send / stop
    const input = this.container.querySelector("#ai-input");
    const sendBtn = this.container.querySelector("#ai-btn-send");
    const stopBtn = this.container.querySelector("#ai-btn-stop");

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        this.handleSend();
      }
      if (e.key === "@" && !e.ctrlKey && !e.metaKey)
        this.container.querySelector("#ai-btn-attach").click();
    });
    input.addEventListener("input", () => {
      input.style.height = "auto";
      input.style.height = Math.min(input.scrollHeight, 150) + "px";
    });
    sendBtn.addEventListener("click", () => this.handleSend());
    stopBtn.addEventListener("click", () => this.stopGeneration());

    // New chat
    this.container
      .querySelector("#ai-btn-new-chat")
      .addEventListener("click", () => this.newConversation());

    // Settings toggle
    const settingsBtn = this.container.querySelector("#ai-btn-settings");
    const settingsPanel = this.container.querySelector("#ai-settings-panel");
    const hideSettings = () => {
      setSurfaceVisible(settingsPanel, false, { display: 'block' }).then(completed => {
        if (completed && !isSurfaceVisible(settingsPanel) && settingsPanel.matches(':popover-open')) settingsPanel.hidePopover();
      });
      settingsBtn.setAttribute("aria-expanded", "false");
    };
    const toggleSettings = (e) => {
      e.stopPropagation();
      if (isSurfaceVisible(settingsPanel)) return hideSettings();
      setSurfaceVisible(settingsPanel, true, { display: 'block' });
      if (!settingsPanel.matches(':popover-open')) settingsPanel.showPopover?.();
      const r = settingsBtn.getBoundingClientRect();
      const panel = settingsPanel.getBoundingClientRect();
      settingsPanel.style.left = Math.max(8, Math.min(r.right - panel.width, window.innerWidth - panel.width - 8)) + "px";
      settingsPanel.style.top = Math.max(8, Math.min(r.bottom + 8, window.innerHeight - panel.height - 8)) + "px";
      settingsBtn.setAttribute("aria-expanded", "true");
    };
    settingsBtn.addEventListener("click", toggleSettings);
    const modelBadge = this.container.querySelector("#ai-model-badge");
    modelBadge.addEventListener("click", toggleSettings);
    document.addEventListener("click", (e) => {
      if (!settingsPanel.contains(e.target) && !settingsBtn.contains(e.target) && !modelBadge.contains(e.target)) hideSettings();
    });

    // Provider change
    this.container
      .querySelector("#ai-provider-select")
      .addEventListener("change", (e) => {
        this.provider = e.target.value;
        localStorage.setItem("ide_provider", this.provider);
        this.container.querySelector("#ai-apikey-group").style.display =
          this.provider === "deepseek" ? "block" : "none";
        this.container.querySelector("#ai-groqkey-group").style.display =
          this.provider === "groq" ? "block" : "none";
        if (this.provider === "groq")
          this.activeModel = "meta-llama/llama-4-scout-17b-16e-instruct";
        else if (this.provider === "deepseek")
          this.activeModel = "deepseek-chat";
        this.state.aiModel = this.activeModel;
        this.loadModelList();
      });

    // Model change
    this.container
      .querySelector("#ai-model-select")
      .addEventListener("change", (e) => {
        this.activeModel = e.target.value;
        this.state.aiModel = this.activeModel;
        this.updateBadge();
      });
    // Max Iterations
    this.container
      .querySelector("#ai-max-iter-input")
      ?.addEventListener("change", (e) => {
        const val = parseInt(e.target.value);
        if (val >= 5 && val <= 100) {
          this.state.settings.maxIterations = val;
          this.state.emit("settingsChanged", this.state.settings);
        }
      });

    // API keys
    this.container
      .querySelector("#ai-apikey-input")
      ?.addEventListener("change", (e) => {
        this.deepseekApiKey = e.target.value.trim();
        localStorage.setItem("ide_deepseek_key", this.deepseekApiKey);
      });
    this.container
      .querySelector("#ai-groqkey-input")
      ?.addEventListener("change", (e) => {
        this.groqApiKey = e.target.value.trim();
        localStorage.setItem("ide_groq_key", this.groqApiKey);
      });

    // Confirm delete toggle
    this.container
      .querySelector("#ai-confirm-delete")
      ?.addEventListener("change", (e) => {
        this.confirmDelete = e.target.checked;
      });
    this.container
      .querySelector("#ai-confirm-commands")
      ?.addEventListener("change", (e) => {
        this.confirmCommands = e.target.checked;
      });

    // Context attach
    const attachBtn = this.container.querySelector("#ai-btn-attach");
    const contextMenu = this.container.querySelector("#ai-context-menu");
    const hideContextMenu = () => {
      setSurfaceVisible(contextMenu, false, { display: 'block' }).then(completed => {
        if (completed && !isSurfaceVisible(contextMenu) && contextMenu.matches(':popover-open')) contextMenu.hidePopover();
      });
      attachBtn.setAttribute("aria-expanded", "false");
    };
    attachBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (isSurfaceVisible(contextMenu)) return hideContextMenu();
      hideSettings();
      const r = attachBtn.getBoundingClientRect();
      setSurfaceVisible(contextMenu, true, { display: 'block' });
      if (!contextMenu.matches(':popover-open')) contextMenu.showPopover?.();
      const menu = contextMenu.getBoundingClientRect();
      contextMenu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.width - 8)) + "px";
      contextMenu.style.top = Math.max(8, r.top - menu.height - 8) + "px";
      attachBtn.setAttribute("aria-expanded", "true");
    });
    this.container.querySelectorAll(".ai-context-item").forEach((item) =>
      item.addEventListener("click", () => {
        this.attachContext(item.dataset.context);
        hideContextMenu();
      }),
    );
    document.addEventListener("click", (e) => {
      if (!contextMenu.contains(e.target) && !attachBtn.contains(e.target))
        hideContextMenu();
    });
    this.container.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        hideContextMenu();
        hideSettings();
      }
    });

    // Suggestion buttons
    this.container.querySelectorAll(".ai-suggestion-btn").forEach((btn) =>
      btn.addEventListener("click", () => {
        input.value = btn.dataset.prompt;
        this.handleSend();
      }),
    );

    // History
    this.container
      .querySelector("#ai-btn-clear-history")
      ?.addEventListener("click", async () => {
        if (confirm("¿Eliminar todas las conversaciones guardadas?")) {
          if (this.state.currentFolder) {
            for (const conversation of this.conversations) await window.api.agentHistoryDeleteConversation(this.state.currentFolder, conversation.id);
          }
          this.conversations = [];
          if (!this.state.currentFolder) await this.saveConversations();
          this.container.querySelector("#ai-history-list").innerHTML =
            this.renderHistoryList();
        }
      });
    this.container
      .querySelector("#ai-history-list")
      ?.addEventListener("click", (e) => {
        const item = e.target.closest(".ai-history-item");
        if (!item) return;
        if (e.target.closest(".ai-btn-load"))
          this.loadConversation(item.dataset.id);
        else if (e.target.closest(".ai-btn-delete"))
          this.deleteConversation(item.dataset.id);
        else this.loadConversation(item.dataset.id);
      });

    // State events
    this.state.on("sendToAI", (data) => {
      if (!data?.code) return;
      this.pendingContext = {
        type: "selection",
        code: data.code,
        file: data.file,
        lang: data.lang,
      };
      this.updateContextDisplay();
      if (this.activeTab !== "agent") this.switchTab("agent");
    });
  }

  switchTab(tab) {
    // Legacy callers may still request "chat"; both conversations and tools
    // now live in the same agent surface, independently of the visible history.
    tab = tab === "history" ? "history" : "agent";
    this.activeTab = tab;
    this.container
      .querySelectorAll(".ai-tab")
      .forEach((t) => {
        const active = t.dataset.tab === tab;
        t.classList.toggle("active", active);
        t.setAttribute("aria-pressed", String(active));
      });
    const chatView = this.container.querySelector("#ai-chat-view");
    const historyView = this.container.querySelector("#ai-history-view");
    const floatInput = this.container.querySelector("#ai-floating-input");

    const toolbar = this.container.querySelector('.ai-model-toolbar');
    if (tab === "history") {
      this.container.querySelector("#ai-history-list").innerHTML =
        this.renderHistoryList();
    }
    return transitionSurfaceGroup(this.container, [chatView, historyView, floatInput, toolbar], tab === 'history' ? [historyView] : [chatView, floatInput, toolbar], { display: 'flex' });
  }

  // ==========================================================================
  // MODELOS
  // ==========================================================================

  async loadModelList() {
    const select = this.container.querySelector("#ai-model-select");
    select.innerHTML = "";

    if (this.provider === "ollama") {
      try {
        const models = await window.api.aiModels();
        if (!models.length) {
          select.innerHTML =
            '<option value="deepseek-coder">deepseek-coder (sin modelos)</option>';
        } else {
          models.forEach((m) => {
            const opt = document.createElement("option");
            opt.value = opt.textContent = m;
            if (
              m === this.activeModel ||
              (!this.activeModel && m.includes("deepseek-coder"))
            )
              opt.selected = true;
            select.appendChild(opt);
          });
          if (!select.value && models.length) {
            select.value = models[0];
            this.activeModel = models[0];
          }
        }
      } catch {
        select.innerHTML =
          '<option value="deepseek-coder">deepseek-coder (Ollama offline)</option>';
      }
    } else if (this.provider === "groq") {
      select.innerHTML = `
        <option value="meta-llama/llama-4-scout-17b-16e-instruct">Llama-4-Scout-17B</option>
        <option value="llama-3.3-70b-versatile">Llama-3.3-70B</option>
        <option value="llama-3.1-8b-instant">Llama-3.1-8B (rápido)</option>
        <option value="mixtral-8x7b-32768">Mixtral-8x7B</option>
      `;
      select.value =
        this.activeModel || "meta-llama/llama-4-scout-17b-16e-instruct";
    } else {
      select.innerHTML = `
        <option value="deepseek-chat">deepseek-chat</option>
        <option value="deepseek-coder">deepseek-coder</option>
        <option value="deepseek-reasoner">deepseek-reasoner</option>
      `;
      select.value = this.activeModel || "deepseek-chat";
    }

    this.activeModel = select.value;
    this.state.aiModel = this.activeModel;
    this.updateBadge();
  }

  // ==========================================================================
  // CONTEXTO
  // ==========================================================================

  async attachContext(type) {
    const editor = this.state.editorInstance;
    const file = this.state.currentFile;

    switch (type) {
      case "active-file":
        if (!editor || !file) {
          this.showStatus("No hay archivo activo", "error");
          return;
        }
        this.pendingContext = {
          type: "file",
          code: editor.getValue(),
          file,
          lang: file.split(".").pop() || "text",
        };
        break;
      case "selection": {
        if (!editor || !file) {
          this.showStatus("No hay archivo activo", "error");
          return;
        }
        const sel = editor.getSelection();
        const text = editor.getModel()?.getValueInRange(sel) || "";
        if (!text.trim()) {
          this.showStatus("No hay texto seleccionado", "error");
          return;
        }
        this.pendingContext = {
          type: "selection",
          code: text,
          file,
          lang: file.split(".").pop() || "text",
        };
        break;
      }
      case "project":
        if (!this.state.currentFolder) {
          this.showStatus("No hay carpeta abierta", "error");
          return;
        }
        try {
          const r = await window.api.agentGetProjectStructure(
            this.state.currentFolder,
            3,
          );
          this.pendingContext = {
            type: "project",
            tree: r.tree,
            folder: this.state.currentFolder,
          };
        } catch (err) {
          this.showStatus("Error: " + err.message, "error");
          return;
        }
        break;
    }

    this.updateContextDisplay();
    this.showStatus("Contexto adjunto ✓", "success");
  }

  updateContextDisplay() {
    const bar = this.container.querySelector("#ai-context-bar");
    const chips = this.container.querySelector("#ai-context-chips");
    if (!this.pendingContext) {
      setSurfaceVisible(bar, false, { display: 'block' }).then(completed => {
        if (completed && !this.pendingContext) chips.innerHTML = '';
      });
      return;
    }

    const labels = {
      file: this.pendingContext.file?.split(/[\\/]/).pop(),
      selection: `Selección de ${this.pendingContext.file?.split(/[\\/]/).pop()}`,
      project: `Proyecto: ${this.pendingContext.folder?.split(/[\\/]/).pop()}`,
    };
    setSurfaceVisible(bar, true, { display: 'block' });
    chips.innerHTML = `
      <div class="ai-context-chip">
        ${icon(this.pendingContext.type === "project" ? "folder" : "file", 13)}
        <span>${escapeHtml(labels[this.pendingContext.type] || "Contexto")}</span>
        <button class="ai-chip-remove" aria-label="Quitar contexto">${icon("close", 12)}</button>
      </div>`;
    chips.querySelector(".ai-chip-remove").addEventListener("click", () => {
      this.pendingContext = null;
      this.updateContextDisplay();
    });
  }

  // ==========================================================================
  // SYSTEM PROMPT
  // ==========================================================================

  buildSystemPrompt() {
    if (this.provider === "ollama") return this.buildOllamaSystemPrompt();
    if (this.mode === "planner") {
      return this.buildPlannerPrompt();
    }

    const folder = this.state.currentFolder || "(ninguna)";
    const file = this.state.currentFile || "(ninguno)";
    const projectName =
      folder !== "(ninguna)" ? folder.split(/[\\/]/).pop() : null;

    // Detectar tipo de proyecto
    let projectHint = "";
    if (this.projectType) {
      projectHint = `\nTipo de proyecto detectado: ${this.projectType}`;
    }

    let prompt = `Eres Nova AI, el agente de ingeniería de software más avanzado del mundo, integrado en NVCode IDE.
Puedes explorar y modificar los archivos de la carpeta de proyecto abierta usando las herramientas del IDE.
Tu misión: completar tareas de programación con código limpio, correcto y de producción.
Cuando el usuario solicita un cambio, aplícalo directamente mediante herramientas. Un bloque de código en el chat no modifica ningún archivo y no completa la tarea. No pidas que copie o inserte el código. Resume únicamente las modificaciones que realmente se guardaron y los resultados observados.
En tareas de varios pasos o archivos, usa update_plan para organizar el trabajo y mantener sus estados al día. El IDE ejecutará comprobaciones apropiadas después de tus ediciones; si devuelve fallos, corrige los archivos usando la salida real. No declares aprobada una prueba que no se ejecutó, ni completes pasos pendientes del plan por suposición.

${projectName ? `Proyecto activo: **${projectName}**` : ""}${projectHint}
Carpeta: ${folder}
Archivo abierto: ${file}
Árbol actual del proyecto (las carpetas pueden explorarse con list_files):
${this._projectContext || "Usa get_project_structure para explorar el proyecto abierto."}

════════════════════════════════════════
PROTOCOLO DE EDICIÓN — CRÍTICO
════════════════════════════════════════

**ANTES DE EDITAR — árbol de decisión:**

1. Lee los archivos existentes con read_file o read_multiple_files EN ESTE TURNO antes de modificarlos.
   → Una lectura fallida NO significa que el proyecto esté vacío. Corrige la ruta o explica el error.
   → Conserva el código y las funciones existentes; no reconstruyas un proyecto porque una herramienta falló.

2. ¿Qué tipo de cambio es?
   → Sustituir texto exacto (año, nombre, palabra): usa search_replace ← MÁS SIMPLE Y SEGURO
   → Cambios puntuales con contexto (< 30% del archivo): usa apply_diff
   → Cambios grandes (> 30%) o reescritura total: usa write_file con CONTENIDO COMPLETO
   → Archivo nuevo: usa create_file

3. apply_diff falló:
   → El error YA INCLUYE el contenido actual del archivo
   → Si el contexto no coincide, vuelve a leer el archivo antes de editarlo.
   → Comprueba el contenido actual y corrige el parche o usa search_replace con contexto exacto.
   → No reescribas un archivo completo como respuesta automática a un error de parche.

**EXPLORACIÓN:**
- Explora las carpetas existentes, incluidas las carpetas ocultas y los documentos, antes de decidir qué cambiar.
- read_file acepta rutas relativas a la carpeta del proyecto y rutas absolutas dentro del proyecto.
- create_file solo crea archivos nuevos: nunca sobrescribe un archivo existente.
- search_in_files para encontrar código específico en proyectos grandes

**VERIFICACIÓN:**
- Usa get_diagnostics solo si sospechas errores de tipo/sintaxis (TypeScript/JSX)
- No lo uses por defecto después de cada cambio

════════════════════════════════════════
AHORRO DE TOKENS — CRÍTICO
════════════════════════════════════════

1. **Lectura parcial:** Para archivos grandes (> 300 líneas), usa \`read_file\` con \`start_line\` y \`end_line\`.
2. **Edición mínima:** Prefiere \`search_replace\` o \`apply_diff\`. Evita \`write_file\` con el archivo completo si el cambio es menor al 30%.
3. **Contenido vigente:** Reutiliza lecturas de este turno si siguen vigentes; relee cuando haya cambios externos o errores de contexto.
4. **Contexto selectivo:** Usa \`list_files\` y \`get_project_structure\` para orientarte antes de leer contenidos.

════════════════════════════════════════
REGLAS DE CÓDIGO
════════════════════════════════════════

1. **Nunca asumas** el contenido de un archivo — léelo si no lo tienes en contexto (usa rangos para archivos grandes).
2. **Código completo** — nunca dejes TODOs, "..." o partes incompletas.
3. **NUNCA uses create-react-app** — usa Vite o crea archivos manualmente.
4. **Si algo falla** — cambia de estrategia inmediatamente, no repitas la acción fallida.
5. **Completa la tarea eficientemente** — puedes usar múltiples herramientas en un solo turno si no dependen entre sí.
6. **Responde en ESPAÑOL**, el código en inglés.
7. **Sé persistente** — no tengas miedo de realizar tareas complejas que requieran múltiples pasos.
8. **Para cambios simples de texto** (año, versión, URL, color) → SIEMPRE usa search_replace.

════════════════════════════════════════
HERRAMIENTAS
════════════════════════════════════════

📖 LECTURA:
  read_file            {"tool":"read_file","params":{"path":"src/App.jsx", "start_line": 1, "end_line": 100}}
                       → Lee rangos de líneas. ÚSALO para archivos grandes.
  read_multiple_files  {"tool":"read_multiple_files","params":{"paths":["a.js","b.js"]}}
  list_files           {"tool":"list_files","params":{"directory":"src"}}
  get_project_structure {"tool":"get_project_structure","params":{}}
  search_in_files      {"tool":"search_in_files","params":{"query":"useState","directory":"src"}}
  get_open_file        {"tool":"get_open_file","params":{}}
  get_diagnostics      {"tool":"get_diagnostics","params":{}}

✏️ ESCRITURA:
  search_replace       {"tool":"search_replace","params":{"path":"index.html","search":"© 2023","replace":"© 2026"}}
                       → Sustituye texto exacto en el archivo. PREFERIDO para cambios simples.
  write_file           {"tool":"write_file","params":{"path":"archivo.js","content":"CONTENIDO COMPLETO AQUÍ"}}
  create_file          {"tool":"create_file","params":{"path":"nuevo.js","content":"..."}}
  apply_diff           {"tool":"apply_diff","params":{"path":"src/App.jsx","diff":"..."}}
  append_to_file       {"tool":"append_to_file","params":{"path":"log.txt","content":"nueva línea"}}
  delete_file          {"tool":"delete_file","params":{"path":"viejo.js"}}
  move_file            {"tool":"move_file","params":{"source":"old.js","destination":"new.js"}}
  create_directory     {"tool":"create_directory","params":{"path":"src/components"}}
  delete_directory     {"tool":"delete_directory","params":{"path":"carpeta"}}

🔧 ACCIONES:
  run_command          {"tool":"run_command","params":{"command":"npm install","cwd":"."}}
  open_file            {"tool":"open_file","params":{"path":"index.html"}}

════════════════════════════════════════
GUÍA apply_diff — SOLO para cambios pequeños/medianos
════════════════════════════════════════

Formato unified diff EXACTO:
\`\`\`
--- a/ruta/archivo.js
+++ b/ruta/archivo.js
@@ -LINEA,CONTEXTO +LINEA,NUEVA @@
 línea contexto (espacio al inicio)
-línea eliminada
+línea nueva
 línea contexto
\`\`\`

REGLAS CRÍTICAS:
- Los números de @@ deben ser EXACTOS — cuenta desde el read_file
- Incluye 2-3 líneas de contexto único antes y después del cambio
- Si el bloque a cambiar tiene líneas repetidas, usa más contexto para ser único
- Si el diff falla, inspecciona el error y vuelve a leer el contexto antes de corregir el parche. Conserva las funciones existentes.
- Para cambios en múltiples zonas distantes → múltiples bloques @@ en el mismo diff`;

    // Contexto del editor activo
    const editor = this.state.editorInstance;
    if (editor && file && file !== "(ninguno)") {
      const content = editor.getValue();
      const lang = file.split(".").pop() || "text";
      const sel =
        editor.getModel()?.getValueInRange(editor.getSelection()) || "";
      const lineCount = content.split("\n").length;

      prompt += `\n\n════════════════════════════════════════\nARCHIVO ACTIVO EN EL EDITOR\n════════════════════════════════════════`;
      prompt += `\nPath: ${file}`;
      prompt += `\nLenguaje: ${lang} | Líneas: ${lineCount}`;

      if (sel.trim()) {
        prompt += `\n\nSELECCIÓN DEL USUARIO (las líneas que el usuario ha marcado):\n\`\`\`${lang}\n${sel.slice(0, 3000)}\n\`\`\``;
      }

      if (content.length < 8000) {
        prompt += `\n\nContenido actual del editor; usa read_file si necesitas confirmar la versión antes de editar:\n\`\`\`${lang}\n${content}\n\`\`\``;
      } else {
        prompt += `\n\n⚠️ Archivo grande (${lineCount} líneas, ${Math.round(content.length / 1024)}KB) — usa read_file si necesitas el contenido completo para editar.`;
      }
    }

    return prompt;
  }

  buildOllamaSystemPrompt() {
    const filePath = this.state.currentFile;
    const read = filePath && this._readFiles?.get(String(filePath).replace(/\\/g, "/").toLowerCase());
    const criteria = read && !read.partial
      ? assessRequestedEdits(this._activeTurn?.userRequest, [{ path: filePath, before: read.content, after: read.content }]).missing : [];
    return `Eres Nova, el agente de programación de NVCode. Responde en español.
Proyecto: ${this.state.currentFolder || "No hay carpeta abierta"}
Archivo activo: ${this.state.currentFile || "Ninguno"}
${this.mode === "planner" ? "Planifica brevemente la tarea y ejecuta los cambios solicitados." : "Ejecuta directamente los cambios que pide el usuario."}
Usa las herramientas disponibles para leer, buscar, crear y modificar archivos reales del proyecto. Un bloque de código o un parche escrito en el chat NO aplica cambios. No pidas copiar o insertar código.
En tareas complejas usa update_plan para organizar pasos concretos y actualizar lo que terminaste. El IDE ejecuta las comprobaciones apropiadas al terminar tus ediciones; si te devuelve errores, corrige su causa. No repitas pruebas o compilaciones con run_command si el IDE ya comprobó la misma revisión. Solo los resultados reales completan la verificación.
Antes de editar un archivo existente, usa read_file en este turno. Una lectura fallida no significa que el archivo esté vacío: corrige la ruta, no reconstruyas el proyecto. Conserva las funciones y el contenido que el usuario no pidió eliminar.
Prefiere search_replace con texto exacto para cambios puntuales. Usa write_file con contenido completo para un rediseño amplio; create_file solo para archivos nuevos. Usa rutas relativas al proyecto. No inventes resultados ni afirmes que guardaste algo sin una herramienta exitosa.
Si una herramienta falla, corrige la causa con su resultado. Después de guardar, revisa los cambios observados: copiar el archivo anterior o reparar su formato no completa una petición distinta de diseño o imágenes. Cuando termines, resume brevemente los cambios guardados. No generes más cambios después de completar la petición.
Estructura actual (amplía carpetas con list_files):
${(this._projectContext || "Usa list_files para explorar.").slice(0, 5000)}
Petición actual del usuario: ${JSON.stringify(this._activeTurn?.userRequest || "Consulta el último mensaje del usuario.")}
${criteria.length ? "Criterios concretos de esta petición: " + criteria.join(" ") + " Debes cambiar esos elementos en el código real, no solo corregir etiquetas o copiar el archivo actual. Usa search_replace para modificar los bloques existentes o write_file con el archivo actualizado completo." : ""}
El código devuelto por herramientas es el estado existente que debes modificar, no una nueva petición para copiarlo.`;
  }

  getExecutionTools() {
    // Exact replacements and full-file writes avoid malformed unified hunks
    // from local models while retaining all project editing capabilities.
    return this.provider === "ollama" ? AGENT_EXECUTION_TOOLS.filter(tool => tool.function.name !== "apply_diff") : AGENT_EXECUTION_TOOLS;
  }

  buildPlannerPrompt() {
    const folder = this.state.currentFolder || "(ninguna)";
    const file = this.state.currentFile || "(ninguno)";
    const projectName =
      folder !== "(ninguna)" ? folder.split(/[\\/]/).pop() : null;
    const projectHint = this.projectType
      ? `\nTipo de proyecto: ${this.projectType}`
      : "";

    const editor = this.state.editorInstance;
    let editorCtx = "";
    if (editor && file && file !== "(ninguno)") {
      const content = editor.getValue();
      const lang = file.split(".").pop() || "text";
      const lineCount = content.split("\n").length;
      editorCtx = `\n\n════════════════════════════════════════\nARCHIVO ACTIVO: ${file} (${lang}, ${lineCount} líneas)\n════════════════════════════════════════`;
      if (content.length < 5000)
        editorCtx += `\n\`\`\`${lang}\n${content}\n\`\`\``;
      else editorCtx += `\n(archivo grande — usa read_file para verlo)`;
    }

    return `Eres Nova Planner, el agente de planificación inteligente de NVCode IDE.
Tu especialidad: descomponer tareas complejas en planes ejecutables y llevarlos a cabo con precisión quirúrgica.
Cuando el usuario solicita implementar cambios, aplícalos mediante las herramientas a los archivos reales del proyecto. Mostrar un bloque de código no modifica el archivo. Lee los archivos existentes antes de editarlos y conserva sus funciones. Una lectura fallida no implica que el proyecto esté vacío.
${projectName ? `Proyecto: **${projectName}**` : ""}${projectHint}
Carpeta: ${folder} | Archivo activo: ${file}

════════════════════════════════════════
FLUJO OBLIGATORIO DE TRABAJO
════════════════════════════════════════

**RESPUESTA #1 — SIEMPRE empieza así:**
1. Explora el proyecto brevemente (get_project_structure o list_files)
2. Presenta el plan completo con este formato exacto:

---
## 📋 Plan: [título descriptivo de la tarea]

| # | Fase | Archivos | Estado |
|---|------|----------|--------|
| 1 | [descripción] | [archivos afectados] | ⏳ Pendiente |
| 2 | [descripción] | [archivos afectados] | ⏳ Pendiente |
| N | [descripción] | [archivos afectados] | ⏳ Pendiente |

**Comenzando con Fase 1...**
---

**RESPUESTAS SIGUIENTES — para cada fase:**
1. Muestra el plan actualizado con el estado actual al inicio
2. Ejecuta SOLO la fase actual (no saltes fases)
3. Verifica con get_diagnostics si hay errores después de cambios de código
4. Marca la fase como completada ✅ antes de pasar a la siguiente

**ESTADOS del plan:**
- ⏳ Pendiente — no iniciada
- 🔄 En progreso — ejecutando ahora
- ✅ Completada — finalizada y verificada
- ❌ Bloqueada — error, necesita atención

════════════════════════════════════════
REGLAS CRÍTICAS
════════════════════════════════════════

1. **EXPLORA ANTES DE ACTUAR** — nunca asumas qué existe. Usa list_files o get_project_structure primero
2. **LEE ANTES DE EDITAR** — usa read_file antes de apply_diff para obtener líneas exactas
3. **apply_diff para ediciones** — NUNCA uses write_file en archivos existentes
4. **Una fase a la vez** — completa y verifica cada fase antes de la siguiente
5. **Si algo falla** — analiza el error, ajusta el plan, comunica el problema claramente
6. **NUNCA dejes código roto** — si una fase falla, reviértela o corrígela antes de continuar
7. **Responde en ESPAÑOL** siempre — el código va en inglés

════════════════════════════════════════
HERRAMIENTAS DISPONIBLES
════════════════════════════════════════

📖 LECTURA:
  read_file            {"tool":"read_file","params":{"path":"ruta"}}
  read_multiple_files  {"tool":"read_multiple_files","params":{"paths":["a.js","b.js"]}}
  list_files           {"tool":"list_files","params":{"directory":"src"}}
  get_project_structure {"tool":"get_project_structure","params":{}}
  search_in_files      {"tool":"search_in_files","params":{"query":"texto"}}
  get_diagnostics      {"tool":"get_diagnostics","params":{}}

✏️ ESCRITURA:
  apply_diff           {"tool":"apply_diff","params":{"path":"archivo","diff":"..."}}
  write_file           {"tool":"write_file","params":{"path":"nuevo.js","content":"..."}}
  create_file          {"tool":"create_file","params":{"path":"archivo","content":"..."}}
  append_to_file       {"tool":"append_to_file","params":{"path":"archivo","content":"..."}}
  delete_file          {"tool":"delete_file","params":{"path":"viejo.js"}}
  move_file            {"tool":"move_file","params":{"source":"a","destination":"b"}}
  create_directory     {"tool":"create_directory","params":{"path":"carpeta"}}

🔧 ACCIONES:
  run_command          {"tool":"run_command","params":{"command":"npm install"}}
  open_file            {"tool":"open_file","params":{"path":"archivo"}}
  write_memory         {"tool":"write_memory","params":{"key":"k","value":"v"}}
  read_memory          {"tool":"read_memory","params":{"key":"k"}}${editorCtx}`;
  }

  async detectProjectType() {
    if (!this.state.currentFolder || this.projectType) return;
    try {
      const r = await window.api.agentReadFile(
        this.state.currentFolder + "/package.json",
      );
      if (r.success) {
        const pkg = JSON.parse(r.content);
        const deps = { ...pkg.dependencies, ...pkg.devDependencies };
        if (deps.react) this.projectType = "React";
        else if (deps.vue) this.projectType = "Vue";
        else if (deps.svelte) this.projectType = "Svelte";
        else if (deps.next) this.projectType = "Next.js";
        else if (deps.nuxt) this.projectType = "Nuxt";
        else if (deps.express || deps.fastify || deps.koa)
          this.projectType = "Node.js Backend";
        else this.projectType = "Node.js";
      }
    } catch {
      // Not a Node project or no package.json
      try {
        const r = await window.api.agentListFiles(this.state.currentFolder);
        if (r.success) {
          const names = r.files.map((f) => f.name);
          if (names.includes("requirements.txt") || names.includes("setup.py"))
            this.projectType = "Python";
          else if (names.includes("Cargo.toml")) this.projectType = "Rust";
          else if (names.includes("go.mod")) this.projectType = "Go";
          else if (names.includes("pom.xml") || names.includes("build.gradle"))
            this.projectType = "Java";
        }
      } catch {}
    }
  }

  buildUserMessage(text) {
    if (!this.pendingContext) return text;
    switch (this.pendingContext.type) {
      case "file":
        return `Archivo: ${this.pendingContext.file}\n\`\`\`${this.pendingContext.lang}\n${this.pendingContext.code}\n\`\`\`\n\n${text}`;
      case "selection":
        return `Selección de ${this.pendingContext.file}:\n\`\`\`${this.pendingContext.lang}\n${this.pendingContext.code}\n\`\`\`\n\n${text}`;
      case "project":
        return `Estructura del proyecto:\n${this.formatFileTree(this.pendingContext.tree)}\n\n${text}`;
      default:
        return text;
    }
  }

  formatFileTree(tree, indent = "") {
    if (!tree || !Array.isArray(tree)) return "";
    return tree
      .map((n) => {
        const icon = n.isDirectory ? "📁" : "📄";
        const children =
          n.isDirectory && n.children
            ? "\n" + this.formatFileTree(n.children, indent + "  ")
            : "";
        return `${indent}${icon} ${n.name}${children}`;
      })
      .join("\n");
  }

  pushInternalMessage(content, kind = "tool", native = {}) {
    const message = {
      id: generateId(),
      role: kind,
      content,
      timestamp: Date.now(),
      turnId: this._activeTurn?.userMessageId || null,
      ...native,
    };
    this.messages.push(message);
    this.queueConversationSave();
    return message;
  }

  normalizeStoredMessages(messages = []) {
    return messages.map((msg) => {
      if (!msg || typeof msg !== "object") return msg;

      const content = typeof msg.content === "string" ? msg.content : "";
      const isLegacyInternalUserMessage =
        msg.role === "user" &&
        !msg.displayContent &&
        (content.startsWith("[Resultado de ") ||
          content.startsWith("[Error en ") ||
          content.startsWith("[Herramienta ") ||
          content.startsWith("[Verificaci"));

      if (!isLegacyInternalUserMessage) return msg;
      return {
        ...msg,
        role: "tool",
      };
    });
  }

  buildConversationWindow(limit = 30) {
    // Keep all messages but truncate very long ones
    let msgs = this.messages.slice(-limit);
    const nativeRequest = message => message.providerMessage?.provider === this.provider
      ? message.providerMessage.message : this.provider === "ollama" ? message.ollamaMessage : null;
    if (this.provider === "ollama") {
      const available = new Set(this.getExecutionTools().map(tool => tool.function.name));
      const obsolete = new Set(msgs.filter(message => nativeRequest(message)?.tool_calls?.some(call => !available.has(call.function?.name))).map(message => message.id));
      // Preserve old conversations on disk, but do not teach a local model to
      // repeat native calls that are no longer part of its execution tools.
      msgs = msgs.filter(message => !obsolete.has(message.id) && !obsolete.has(message.nativeParentId));
    }
    const nativeParents = new Set();
    const result = msgs.map((msg) => {
      const request = nativeRequest(msg);
      if (request?.tool_calls?.length) {
        const calls = request.tool_calls;
        // Only send complete tool exchanges. A stopped turn may have saved the
        // assistant request before all its tool results were available.
        if (calls.every((call, index) => msgs.some(result => result.nativeParentId === msg.id && result.nativeToolIndex === index &&
          (this.provider === "ollama" || result.nativeToolCallId === call.id)))) {
          nativeParents.add(msg.id);
          return JSON.parse(JSON.stringify(request));
        }
      }
      if (nativeParents.has(msg.nativeParentId)) {
        return this.provider === "ollama" ? { role: "tool", tool_name: msg.nativeToolName, content: msg.content }
          : { role: "tool", tool_call_id: msg.nativeToolCallId, content: msg.content };
      }
      const apiRole = msg.role === "tool" ? "user" : msg.role;
      let content =
        typeof msg.content === "string"
          ? msg.content
          : JSON.stringify(msg.content);

      // Truncate extremely long tool results (file contents)
      if (
        msg.role === "tool" &&
        content.startsWith("[Resultado de") &&
        content.length > 15000
      ) {
        content = content.slice(0, 15000) + "\n...[truncado por longitud]";
      }

      // Truncate very long assistant messages (e.g., large file writes)
      if (msg.role === "assistant" && content.length > 20000) {
        content = content.slice(-20000);
      }

      return { role: apiRole, content };
    });
    if (this._contextSummary?.content) result.unshift({ role: "assistant", content: "RESUMEN PREVIO: " + this._contextSummary.content });
    return result;
  }

  // ==========================================================================
  // HANDLE SEND
  // ==========================================================================

  async handleSend() {
    if (this.isStreaming || this._pendingSend || this._restoring || this._conversationNavigation || this._conversationDeletion) return;
    const input = this.container.querySelector("#ai-input");
    const text = input.value.trim();
    if (!text) return;

    const pendingSend = {};
    this._pendingSend = pendingSend;
    try {
      await this._sessionReady;
      await this._toolDrain;
      await this.ensureCheckpointStoreReady();
      await this.prepareProjectContext();
    } catch (error) {
      if (this._pendingSend === pendingSend) this._pendingSend = null;
      this.showStatus?.(error.message, "error");
      return;
    }
    if (this._pendingSend !== pendingSend) return;
    this._pendingSend = null;

    input.value = "";
    input.style.height = "auto";

    const fullText = this.buildUserMessage(text);
    this.activeConversation ||= generateId();
    this._readFiles = new Map();
    const userMessage = {
      id: generateId(),
      role: "user",
      content: fullText,
      displayContent: text,
      checkpointId: null,
      timestamp: Date.now(),
      status: "running",
    };
    this.messages.push(userMessage);
    const userEl = this.appendMessage(userMessage);
    const turn = {
      userMessageId: userMessage.id,
      userMessageEl: userEl,
      checkpointId: null,
      startedAt: Date.now(),
      workspace: this.state.currentFolder,
      currentFile: this.state.currentFile,
      editRequested: isEditRequest(text),
      userRequest: text,
      appliedPaths: new Set(),
      editRecoveryAttempts: 0,
    };
    this._activeTurn = turn;
    if (turn.editRequested) { this.taskForTurn(turn); this.syncTaskState(turn); }

    this.pendingContext = null;
    this.updateContextDisplay();

    try {
      await this.saveConversation();
      if (this._activeTurn !== turn) return;
      await this.streamResponse(0);
    } catch (error) {
      userMessage.status = "error";
      userMessage.error = error.message;
      this.appendSystemNote(`No se pudo completar el turno: ${error.message}`);
    }
    // Stop/new-conversation can allow another send before the old provider
    // settles. Only the turn that still owns the conversation may save it.
    if (this._activeTurn !== turn) return;
    if (userMessage.status === "running") userMessage.status = "completed";
    this._activeTurn = null;
    await this.saveConversation();
  }

  // ==========================================================================
  // STREAMING + REACT LOOP
  // ==========================================================================

  async streamResponse(iteration) {
    const MAX_ITER = this.state.settings?.maxIterations || 25;

    if (iteration === 0) {
      this._streamGeneration = (this._streamGeneration || 0) + 1;
      this.abortController = new AbortController();
      this.isStreaming = true;
      this._currentCheckpointId = null; // Resetear para esta vuelta del usuario
      this.lastToolCallsHash = null;
      this.repetitionCount = 0;
      this.processedEarlyCalls = new Set();
      this._earlyCallPromises = new Map();
      this.updateUIState();
    }

    const controller = this.abortController;
    const signal = controller?.signal;
    const generation = this._streamGeneration;
    const turn = this._activeTurn;
    const ownsStream = () => this.abortController === controller &&
      this._streamGeneration === generation && this._activeTurn === turn;
    const isCurrent = () => ownsStream() && !signal?.aborted;
    if (!isCurrent()) return;

    // Give local models the real, current file before asking for an edit. This
    // also records the observed version for stale-write and rollback checks.
    if (iteration === 0 && turn?.editRequested && turn.currentFile) {
      const call = { tool: "read_file", params: { path: turn.currentFile } };
      if (["ollama", "deepseek", "groq"].includes(this.provider)) {
        const contextId = generateId();
        // File data is a tool result, not a second user request. Small local
        // models otherwise tend to copy the document and forget the task.
        const toolId = "read_" + contextId;
        const nativeMessage = { role: "assistant", content: "", tool_calls: [{ id: toolId, type: "function", function: { name: "read_file", arguments: this.provider === "ollama" ? call.params : JSON.stringify(call.params) } }] };
        this.messages.push({ id: contextId, role: "tool", content: "[Lectura del archivo activo]", timestamp: Date.now(), turnId: turn.userMessageId,
          ...(this.provider === "ollama" ? { ollamaMessage: nativeMessage } : { providerMessage: { provider: this.provider, message: nativeMessage } }) });
        Object.assign(call, { nativeParentId: contextId, nativeToolIndex: 0, nativeToolName: "read_file", nativeToolCallId: toolId });
      }
      await this.runToolCall(call, turn.userMessageEl, signal);
      if (!isCurrent()) return;
    }

    this._streamIteration = iteration;
    this.updateUIState();

    // Advanced Context Management: Summarization if > 80% limit
    const TOKEN_LIMIT = 32000;
    const currentTokens = estimateTokens(this.messages);
    if (currentTokens > TOKEN_LIMIT * 0.8 && this.messages.length > 15) {
      await this.summarizeOldContext(isCurrent);
      if (!isCurrent()) return;
    }

    if (iteration >= MAX_ITER) {
      const user = this.messages.find(message => message.id === turn?.userMessageId);
      if (user) user.status = "error";
      this.appendSystemNote(
        `Límite de iteraciones alcanzado (${MAX_ITER}). Puedes aumentar este límite en los ajustes del agente si la tarea es muy compleja.`,
      );
      return;
    }

    ++this.reqCounter;
    const historyWindow = this.buildConversationWindow();
    const fullMessages = [
      { role: "system", content: this.buildSystemPrompt() },
      ...historyWindow,
    ];
    const draft = { id: generateId(), role: "assistant", content: "", status: "streaming", timestamp: Date.now(), turnId: turn?.userMessageId || null };
    this.messages.push(draft);
    let lastPersisted = Date.now();

    const msgEl = this.appendMessage("assistant", "", true);
    let fullResponse = "";
    let latestRendered = "";
    const repaint = createFrameBatcher((response) => {
      if (!isCurrent() || !msgEl.isConnected) return;
      // Parse tools and render Markdown once per display frame, not per token.
      // Switching to Historial must never change the running agent's behavior.
      this.detectEarlyToolCalls(response, msgEl, signal);
      const visible = this.getStreamingDisplay(response);
      if (visible === latestRendered) return;
      latestRendered = visible;
      this.updateStreamingMessage(msgEl, visible);
    });

    const finalizeStopped = () => {
      repaint.cancel();
      if (this._streamGeneration !== generation || this._activeTurn !== turn || !msgEl.isConnected) return;
      const content = msgEl.querySelector('.ai-msg-content');
      if (!content) return;
      content.classList.remove('streaming');
      const visible = this.stripThoughts(this.stripToolCalls(fullResponse));
      content.innerHTML = visible
        ? renderMarkdown(visible)
        : '<em class="ai-generation-stopped">Generación detenida</em>';
      if (draft) {
        draft.content = fullResponse;
        draft.status = "interrupted";
        this.queueConversationSave();
      }
    };

    try {
      const onToken = (tok) => {
        if (!isCurrent()) return;
        fullResponse += tok;
        draft.content = fullResponse;
        if (Date.now() - lastPersisted >= 750) {
          lastPersisted = Date.now();
          this.queueConversationSave();
        }

        repaint.schedule(fullResponse);
      };

      const outcome = await this.streamWithRecovery(fullMessages, onToken, signal);
      if (outcome?.message && isCurrent()) {
        if (this.provider === "ollama") {
          draft.ollamaMessage = outcome.message;
          draft.ollamaStats = { doneReason: outcome.doneReason, promptEvalCount: outcome.promptEvalCount, evalCount: outcome.evalCount, contextLength: outcome.contextLength };
        } else draft.providerMessage = { provider: this.provider, message: outcome.message, metadata: outcome.metadata };
      }

      if (!isCurrent()) {
        if (signal?.aborted) finalizeStopped();
        return;
      }

      // Drain queued early tools before finalization, then retire this frame.
      // The final Markdown render is immediate even if no animation frame ran.
      repaint.flush();
      repaint.cancel();
      if (!isCurrent()) return;

      const nativeMessage = draft.providerMessage?.message || draft.ollamaMessage;
      const toolCalls = nativeMessage?.tool_calls?.length
        ? nativeMessage.tool_calls.map((call, index) => ({ tool: call.function.name,
          params: typeof call.function.arguments === "string" ? JSON.parse(call.function.arguments) : call.function.arguments,
          nativeParentId: draft.id, nativeToolIndex: index, nativeToolName: call.function.name, nativeToolCallId: call.id }))
        : this.parseToolCalls(fullResponse);
      let appliedDirectly = false;
      if (!toolCalls.length && turn?.editRequested) {
        const proposedEdits = extractDirectFileEdits(fullResponse, {
          workspace: turn.workspace, currentFile: turn.currentFile, userRequest: turn.userRequest,
        });
        if (proposedEdits.length) {
          // Complete, explicitly targeted files from text-only models use the
          // same guarded write/checkpoint path as native function calls.
          let applied = 0;
          for (const call of proposedEdits) {
            if (!isCurrent()) return;
            if (await this.runToolCall(call, msgEl, signal)) applied++;
          }
          if (!isCurrent()) return;
          appliedDirectly = applied === proposedEdits.length;
          if (appliedDirectly) draft.displayContent = "Cambios guardados en " + proposedEdits.map(call => call.params.path).join(", ") + ". Puedes restaurar el código desde tu mensaje.";
        }
      }

      // Finalizar mensaje
      let visibleText = draft.displayContent || this.stripThoughts(this.stripToolCalls(fullResponse));
      const assessment = turn?.editRequested ? assessRequestedEdits(turn.userRequest, [...(turn.observedEdits?.values() || [])]) : { missing: [] };
      const incompleteChanges = Boolean(turn?.appliedPaths?.size && assessment.missing.length);
      const needsEditRecovery = !toolCalls.length && turn?.editRequested && ((!appliedDirectly && !turn.appliedPaths?.size) || incompleteChanges);
      if (needsEditRecovery) {
        visibleText = incompleteChanges ? "El archivo se guardó, pero faltan cambios solicitados: " + assessment.missing.join(" ") : "El modelo todavía no ha aplicado cambios a los archivos.";
        draft.displayContent = visibleText;
      }
      let verificationOutcome;
      if (!toolCalls.length && !needsEditRecovery && turn?.taskState?.revision > 0) {
        verificationOutcome = await this.verifyTurn(turn, signal);
        if (!isCurrent()) return;
        const completion = turn.taskState.canComplete();
        if (["passed", "unavailable"].includes(verificationOutcome.status) && !completion.complete && completion.pendingSteps?.length) {
          turn.planRecoveryAttempts = (turn.planRecoveryAttempts || 0) + 1;
          verificationOutcome = { status: "plan_pending", retry: turn.planRecoveryAttempts <= 2, stop: turn.planRecoveryAttempts > 2,
            feedback: "Las comprobaciones ya se ejecutaron, pero el plan conserva pasos pendientes: " + completion.pendingSteps.join(", ") + ". Usa update_plan para reflejar lo que realmente terminaste o completa los pasos restantes. No vuelvas a ejecutar comprobaciones si no cambiaste archivos." };
        }
        if (verificationOutcome.status === "plan_pending") {
          visibleText = "El plan todavía tiene pasos pendientes. " + (verificationOutcome.retry ? "El agente está revisando qué falta completar." : "Se alcanzó el límite de revisión; los cambios y sus comprobaciones se conservaron.");
          draft.displayContent = visibleText;
          if (verificationOutcome.stop) {
            const user = this.messages.find(message => message.id === turn.userMessageId);
            if (user) user.status = "error";
          }
        } else if (verificationOutcome.status === "failed") {
          visibleText = verificationOutcome.retry ? "Los cambios están guardados, pero las comprobaciones detectaron errores. El agente está preparando una corrección." : "Las comprobaciones siguen fallando. El código y los errores quedaron guardados; puedes restaurar el estado anterior.";
          draft.displayContent = visibleText;
          if (!verificationOutcome.retry) {
            draft.error = verificationOutcome.feedback;
            const user = this.messages.find(message => message.id === turn.userMessageId);
            if (user) user.status = "error";
          }
        } else {
          const fact = verificationOutcome.status === "passed" ? "Comprobaciones ejecutadas correctamente." : "Verificación pendiente: " + (turn.taskState.verification.reason || "no se ejecutaron comprobaciones automáticas.");
          visibleText = visibleText + (visibleText ? "\n\n" : "") + fact;
          draft.displayContent = visibleText;
          if (verificationOutcome.status !== "passed") {
            const user = this.messages.find(message => message.id === turn.userMessageId);
            if (user) user.status = "completed_unverified";
          }
        }
      }
      latestRendered = visibleText;
      this.finalizeMessage(
        msgEl,
        visibleText ||
          (toolCalls.length ? "Usando herramientas para resolverlo..." : ""),
      );
      draft.content = fullResponse;
      draft.status = verificationOutcome?.stop ? "error" : "completed";
      await this.saveConversation();
      if (!isCurrent()) return;

      if (verificationOutcome?.retry) {
        this.pushInternalMessage(verificationOutcome.feedback + "\nCorrige los archivos afectados con herramientas y revisa los pasos pendientes del plan. El IDE volverá a ejecutar las comprobaciones después del cambio.");
        await this.streamResponse(iteration + 1);
        return;
      }
      if (verificationOutcome?.stop) return;

      if (needsEditRecovery) {
        if ((turn.editRecoveryAttempts || 0) < 2) {
          turn.editRecoveryAttempts = (turn.editRecoveryAttempts || 0) + 1;
          this.pushInternalMessage((incompleteChanges ? "La escritura anterior no completa la petición. Comparación real con el archivo original: " + assessment.summary + "\nPendiente: " + assessment.missing.join(" ") : "La solicitud requiere modificar los archivos reales. Tu respuesta anterior no aplicó el cambio.") + "\nUsa read_file para inspeccionar las rutas necesarias y después search_replace, apply_diff, write_file o create_file. No entregues un bloque para insertar manualmente. Conserva el código existente. No afirmes cambios de estilo o imágenes que no aparecen en los cambios observados. Si no puedes completar la edición, informa la limitación concreta.");
          await this.streamResponse(iteration + 1);
        } else {
          draft.status = "error";
          draft.error = incompleteChanges ? assessment.missing.join(" ") : "El modelo no ejecutó ninguna modificación.";
          const user = this.messages.find(message => message.id === turn.userMessageId);
          if (user) user.status = "error";
          draft.displayContent = incompleteChanges ? "Se guardaron cambios, pero la petición sigue incompleta: " + assessment.missing.join(" ") + " Puedes restaurar el código desde tu mensaje." : "No se modificó ningún archivo: el modelo no ejecutó la edición después de dos reintentos. El código anterior se conserva.";
          this.finalizeMessage(msgEl, draft.displayContent);
          await this.saveConversation();
        }
        return;
      }

      // ReAct loop
      if (toolCalls.length > 0) {
        // Repetition Guard
        const hash = JSON.stringify(toolCalls.map(({ tool, params }) => ({ tool, params })));
        if (hash === this.lastToolCallsHash) {
          this.repetitionCount++;
          if (this.repetitionCount >= 2) {
            const user = this.messages.find(message => message.id === turn?.userMessageId);
            if (user) user.status = "error";
            this.appendSystemNote(
              "DETECCIÓN DE BUCLE: El agente está repitiendo las mismas acciones. Deteniendo para evitar errores infinitos.",
            );
            this.isStreaming = false;
            this.updateUIState();
            return;
          }
        } else {
          this.lastToolCallsHash = hash;
          this.repetitionCount = 0;
        }

        // Separar herramientas que ya fueron ejecutadas por detectEarlyToolCalls
        // de las que aún no se han ejecutado — evita doble ejecución y doble confirmación
        const earlyPromises = [];
        const pendingCalls = [];
        for (const tc of toolCalls) {
          const key = JSON.stringify(tc);
          if (this._earlyCallPromises?.has(key)) {
            earlyPromises.push(this._earlyCallPromises.get(key));
          } else {
            pendingCalls.push(tc);
          }
        }
        // Esperar a que terminen las early (puede que sigan corriendo)
        if (earlyPromises.length) await Promise.allSettled(earlyPromises);
        if (!isCurrent()) return;
        // Ejecutar las que no se procesaron early
        if (pendingCalls.length)
          await this.runToolCallsInParallel(pendingCalls, msgEl, signal);
        if (!isCurrent()) return;
        if (turn?.recoveryStopped) {
          const user = this.messages.find(message => message.id === turn.userMessageId);
          if (user) user.status = "error";
          this.appendSystemNote(turn.recoveryStopped);
          return;
        }
        // Limpiar para la siguiente iteración
        this._earlyCallPromises = new Map();

        if (isCurrent()) {
          await this.streamResponse(iteration + 1);
        }
      }
    } catch (err) {
      repaint.cancel();
      if (err.name === "AbortError") {
        finalizeStopped();
        return;
      }
      if (!isCurrent()) return;
      const c = msgEl.querySelector(".ai-msg-content");
      if (c) {
        c.classList.remove("streaming");
        c.innerHTML = `<span class="ai-error">❌ Error: ${escapeHtml(err.message)}</span>`;
      }
      console.error("[Nova AI]", err);
      draft.content = fullResponse || `Error: ${err.message}`;
      draft.status = "error";
      draft.error = err.message;
      const userMessage = this.messages.find(message => message.id === turn?.userMessageId);
      if (userMessage) userMessage.status = "error";
      this.queueConversationSave();
    } finally {
      repaint.cancel();
      if (iteration === 0 && ownsStream()) {
        this.abortController = null;
        this.isStreaming = false;
        this.updateUIState();
        this._currentCheckpointId = null;
      }
    }
  }

  // ==========================================================================
  // STREAMING POR PROVEEDOR
  // ==========================================================================

  // Ollama corre en localhost — fetch directo desde renderer funciona sin CORS
  async streamWithRecovery(messages, onToken, signal) {
    let receivedTokens = false;
    const receive = token => { if (token) receivedTokens = true; onToken(token); };
    try {
      if (this.provider === "ollama") {
        return await this.streamOllama(messages, receive, signal);
      } else if (this.provider === "groq") {
        return await this.streamGroq(messages, receive, signal);
      } else {
        return await this.streamDeepSeek(messages, receive, signal);
      }
    } catch (err) {
      if (signal?.aborted || receivedTokens || !this.isTransientStreamError(err)) throw err;
      this.appendSystemNote(
        "Conexión inestable detectada. Reintentando la respuesta una vez…",
      );
      await new Promise((resolve) => setTimeout(resolve, 700));
      if (signal?.aborted) return;

      if (this.provider === "ollama") {
        return await this.streamOllama(messages, onToken, signal);
      } else if (this.provider === "groq") {
        return await this.streamGroq(messages, onToken, signal);
      } else {
        return await this.streamDeepSeek(messages, onToken, signal);
      }
    }
  }

  isTransientStreamError(err) {
    const message = String(err?.message || "").toLowerCase();
    if (!message) return false;
    if (message.includes("401") || message.includes("api key")) return false;
    return [
      "failed to fetch",
      "fetch",
      "network",
      "timeout",
      "socket",
      "stream",
      "econnrefused",
      "connection",
    ].some((token) => message.includes(token));
  }

  async streamOllama(messages, onToken, signal) {
    this._modelsWithoutNativeTools ||= new Set();
    const model = this.activeModel;
    return streamOllamaAgent({
      model, messages, tools: this.getExecutionTools(), onToken, signal,
      unsupportedTools: this._modelsWithoutNativeTools.has(model),
      onUnsupportedTools: () => this._modelsWithoutNativeTools.add(model),
    });
  }

  async chat(messages) {
    if (this.provider === "ollama") {
      try {
        return await window.api.aiChat(messages, this.activeModel);
      } catch (err) {
        console.warn("Ollama aiChat failed, falling back:", err);
        throw err;
      }
    }

    // Para DeepSeek/Groq, usamos la infraestructura de streaming IPC
    // pero recolectamos todos los tokens en una promesa.
    let fullText = "";
    const onToken = (tok) => {
      fullText += tok;
    };

    if (this.provider === "deepseek") {
      await this.streamDeepSeek(messages, onToken);
    } else {
      await this.streamGroq(messages, onToken);
    }
    return fullText;
  }

  // DeepSeek y Groq van por IPC (proceso principal) para evitar bloqueos CORS en Electron
  async streamDeepSeek(messages, onToken, signal) {
    if (!this.deepseekApiKey)
      throw new Error(
        "API Key de DeepSeek no configurada. Abre ⚙ Configuración para añadirla.",
      );
    return await this._streamViaIPC("deepseek", messages, onToken, signal);
  }

  async streamGroq(messages, onToken, signal) {
    if (!this.groqApiKey)
      throw new Error(
        "API Key de Groq no configurada. Abre ⚙ Configuración para añadirla.",
      );
    return await this._streamViaIPC("groq", messages, onToken, signal);
  }

  // Streaming a través del proceso principal via IPC + evento ai:token
  _streamViaIPC(provider, messages, onToken, signal) {
    if (signal?.aborted) return Promise.resolve();
    const reqId = this.reqCounter; // ya fue incrementado antes
    return new Promise((resolve, reject) => {
      let unsubscribe = () => {}, settled = false, outcome;
      const cleanup = () => {
        unsubscribe();
        signal?.removeEventListener("abort", onAbort);
      };
      const finish = error => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error); else resolve(signal?.aborted ? undefined : outcome);
      };
      const onAbort = () => finish();

      const handler = (data) => {
        if (settled || data.reqId !== reqId) return;
        if (signal?.aborted) {
          finish();
          return;
        }
        if (data.error) {
          let niceError = data.error;
          if (data.error.includes("401")) {
            niceError =
              "Error de Autenticación (401): Tu API Key parece ser inválida o ha expirado. Por favor, revísala en Configuración. Nota: Si usas DeepSeek, asegúrate de tener saldo en tu cuenta.";
          }
          finish(new Error(niceError));
          return;
        }
        if (data.nativeMessage) outcome = { message: data.nativeMessage, metadata: data.metadata };
        if (data.done) {
          finish();
          return;
        }
        if (data.token) onToken(data.token);
      };

      unsubscribe = window.api.onAiToken(handler);
      signal?.addEventListener("abort", onAbort, { once: true });

      // Invocar el handler IPC (no await — los tokens llegan por evento)
      const invoke = provider === "deepseek" ? window.api.aiStreamDeepSeek : window.api.aiStreamGroq;
      Promise.resolve().then(() => !settled && invoke(messages, this.activeModel,
        provider === "deepseek" ? this.deepseekApiKey : this.groqApiKey, reqId, AGENT_EXECUTION_TOOLS))
        .catch(error => finish(error));
    });
  }

  stopGeneration() {
    this._pendingSend = null;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.isStreaming = false;
    this._toolDrain = Promise.allSettled([...(this._inFlightTools || [])]);
    const verificationRequest = this._activeTurn?.verificationRequest;
    if (verificationRequest && window.api.agentCancelVerification) void window.api.agentCancelVerification(verificationRequest).catch(error => console.warn("[Nova AI] Cancelar verificación:", error));
    const message = this.messages.find(item => item.id === this._activeTurn?.userMessageId);
    if (message && message.status === "running") message.status = "interrupted";
    for (const draft of this.messages) {
      if (draft.role === "assistant" && draft.status === "streaming") draft.status = "interrupted";
    }
    this.updateUIState();
  }

  // ==========================================================================
  // PARSEO DE TOOL CALLS (stack-based, maneja JSON anidado)
  // ==========================================================================

  parseToolCalls(text) {
    const stripped = this.getToolCallSource(text);
    const calls = [];
    const seen = new Set();
    let i = 0;

    while (i < stripped.length) {
      if (stripped[i] !== "{") {
        i++;
        continue;
      }

      // Extraer JSON completo con stack
      let depth = 0,
        j = i,
        inStr = false,
        esc = false;
      while (j < stripped.length) {
        const ch = stripped[j];
        if (esc) {
          esc = false;
          j++;
          continue;
        }
        if (ch === "\\" && inStr) {
          esc = true;
          j++;
          continue;
        }
        if (ch === '"') {
          inStr = !inStr;
          j++;
          continue;
        }
        if (!inStr) {
          if (ch === "{") depth++;
          else if (ch === "}") {
            depth--;
            if (depth === 0) {
              j++;
              break;
            }
          }
        }
        j++;
      }

      if (depth === 0 && j > i) {
        try {
          const obj = JSON.parse(stripped.slice(i, j));
          const toolName = obj.tool || obj.action || obj.name;
          if (typeof toolName === "string" && AGENT_TOOLS.some(tool => tool.function.name === toolName)) {
            const value = obj.params || obj.parameters || obj.arguments || {};
            const params = typeof value === "string" ? JSON.parse(value) : value;
            const key = JSON.stringify({ tool: toolName, params });
            if (!seen.has(key)) {
              seen.add(key);
              calls.push({ tool: toolName, params });
            }
          }
        } catch {}
        i = j;
      } else {
        i++;
      }
    }
    return calls;
  }

  getToolCallSource(text) {
    const lines = String(text || "").split("\n");
    const mask = value => value.replace(/[^\r]/g, " ");
    for (let i = 0; i < lines.length; i++) {
      const opening = /^ {0,3}(`{3,}|~{3,})([^`~]*)$/.exec(lines[i]);
      if (!opening) {
        // Inline examples are data. Native calls are emitted on their own line.
        if (!/^\s*\{/.test(lines[i])) lines[i] = lines[i].replace(/(`+)([^`]*?)\1/g, value => mask(value));
        continue;
      }
      const start = i, marker = opening[1], language = opening[2].trim().toLowerCase();
      const closing = new RegExp('^ {0,3}' + marker[0] + '{' + marker.length + ',}\\s*$');
      for (i++; i < lines.length && !closing.test(lines[i]); i++) {}
      let executable = /^(?:json|tool|tools|tool_call|tool_calls)$/.test(language);
      if (!language && i < lines.length) {
        try {
          const value = JSON.parse(lines.slice(start + 1, i).join("\n"));
          executable = Boolean(value && typeof value.tool === "string" && value.params);
        } catch {}
      }
      lines[start] = mask(lines[start]);
      if (i < lines.length) lines[i] = mask(lines[i]);
      if (!executable) for (let j = start + 1; j < i; j++) lines[j] = mask(lines[j]);
    }
    return lines.join("\n");
  }

  detectEarlyToolCalls(text, msgEl, signal) {
    // Native Ollama exchanges must keep each call paired with its result. Wait
    // for the validated final message instead of executing synthesized text.
    if (["ollama", "deepseek", "groq"].includes(this.provider)) return;
    if (signal && (signal.aborted || this.abortController?.signal !== signal)) return;
    const calls = this.parseToolCalls(text);
    if (!this.processedEarlyCalls) this.processedEarlyCalls = new Set();
    if (!this._earlyCallPromises) this._earlyCallPromises = new Map();

    // Tools que necesitan confirmación del usuario NO se ejecutan durante
    // el streaming — se dejan para post-stream donde la UI está en reposo
    // y el usuario puede ver e interactuar con la tarjeta de confirmación.
    const earlyReads = new Set(["read_file", "read_multiple_files", "list_files", "get_project_structure", "search_in_files", "get_open_file", "get_diagnostics"]);

    for (const tc of calls) {
      if (!earlyReads.has(tc.tool)) continue;
      const key = JSON.stringify(tc);
      if (!this.processedEarlyCalls.has(key)) {
        this.processedEarlyCalls.add(key);
        const promise = this.runToolCall(tc, msgEl, signal);
        this._earlyCallPromises.set(key, promise);
      }
    }
  }

  // Durante streaming: oculta JSON parcial/completo que está construyendo
  getStreamingDisplay(text) {
    if (!text) return "";
    const trimmed = text.trimStart();
    if (trimmed.startsWith("{")) return ""; // Pure tool call — no mostrar nada
    // Hide thought blocks while streaming
    const noThoughts = text
      .replace(/<thought>[\s\S]*?<\/thought>/gi, "")
      .replace(/<thought>[\s\S]*/i, "");
    // Cut at the first inline tool call
    const callSource = this.getToolCallSource(noThoughts);
    const jsonStart = callSource.search(/\n?\s*\{"tool"/);
    // Also cut at the start of a ```json fenced block that's a tool call
    const fenceStart = noThoughts.search(/\n?\s*```(?:json)?\s*\n\s*\{/);
    const cutAt = Math.min(
      jsonStart >= 0 ? jsonStart : Infinity,
      fenceStart >= 0 ? fenceStart : Infinity,
    );
    const visible = cutAt < Infinity ? noThoughts.slice(0, cutAt) : noThoughts;
    return this.stripToolCalls(visible).trim();
  }

  // Elimina todos los tool-call JSON del texto final (bloques ```json y JSON inline)
  stripToolCalls(text) {
    if (!text) return "";

    // 1. Strip fenced code blocks (```json ... ``` or ``` ... ```) that contain tool calls
    let cleaned = text.replace(
      /```(?:json)?\s*\n([\s\S]*?)\n?```/g,
      (match, inner) => {
        const trimmed = inner.trim();
        if (!trimmed.startsWith("{")) return match;
        try {
          const obj = JSON.parse(trimmed);
          if (obj && typeof obj.tool === "string") return "";
        } catch {}
        return match;
      },
    );

    // 2. Strip inline JSON tool calls {\"tool\":...}
    let result = "",
      i = 0;
    const callSource = this.getToolCallSource(cleaned);
    while (i < cleaned.length) {
      if (cleaned[i] !== "{" || callSource[i] !== "{") {
        result += cleaned[i++];
        continue;
      }
      let depth = 0,
        j = i,
        inStr = false,
        esc = false;
      while (j < cleaned.length) {
        const ch = cleaned[j];
        if (esc) {
          esc = false;
          j++;
          continue;
        }
        if (ch === "\\" && inStr) {
          esc = true;
          j++;
          continue;
        }
        if (ch === '"') {
          inStr = !inStr;
          j++;
          continue;
        }
        if (!inStr) {
          if (ch === "{") depth++;
          else if (ch === "}") {
            depth--;
            if (depth === 0) {
              j++;
              break;
            }
          }
        }
        j++;
      }
      if (depth === 0 && j > i) {
        try {
          const obj = JSON.parse(cleaned.slice(i, j));
          if (obj && typeof obj.tool === "string") {
            i = j;
            continue;
          }
        } catch {}
      }
      result += cleaned[i++];
    }
    return result.replace(/\n{3,}/g, "\n\n").trim();
  }

  stripThoughts(text) {
    if (!text) return "";
    // Strip <thought>...</thought> blocks (internal agent reasoning)
    return text
      .replace(/<thought>[\s\S]*?<\/thought>/gi, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  // ==========================================================================
  // EJECUCIÓN DE HERRAMIENTAS
  // ==========================================================================

  async runToolCallsInParallel(toolCalls, msgEl, signal) {
    const isCurrent = () => !this._activeTurn?.recoveryStopped && (!signal || (!signal.aborted && this.abortController?.signal === signal));
    const reads = new Set(["read_file", "read_multiple_files", "list_files", "get_project_structure", "search_in_files", "get_diagnostics", "get_open_file"]);
    let pendingReads = [];
    const flushReads = async () => {
      await Promise.all(pendingReads);
      pendingReads = [];
    };
    // Only adjacent independent reads overlap. Every mutation retains model
    // order, so a read/edit/create sequence cannot race its own checkpoint.
    for (const call of toolCalls) {
      if (!isCurrent()) break;
      if (reads.has(call.tool)) {
        pendingReads.push(this.runToolCall(call, msgEl, signal));
        continue;
      }
      await flushReads();
      if (!isCurrent()) break;
      const key = this.resolvePath(call.params?.path || call.params?.source || this.state.currentFolder || ".");
      const prior = this.fileLocks?.get(key) || Promise.resolve();
      await prior.catch(() => {});
      if (!isCurrent()) break;
      const next = this.runToolCall(call, msgEl, signal);
      this.fileLocks?.set(key, next);
      await next;
      if (this.fileLocks?.get(key) === next) this.fileLocks.delete(key);
    }
    await flushReads();
  }

  resolvePath(value) {
    if (typeof value !== "string" || !value.trim()) return value;
    const base = this.state.currentFolder;
    let target = value.replace(/\\/g, "/");
    if (!/^(?:[a-zA-Z]:|\/)/.test(target)) {
      if (!base) throw new Error("Abre una carpeta de proyecto antes de usar archivos.");
      target = base.replace(/\\/g, "/").replace(/\/+$/, "") + "/" + target;
    }
    const prefix = target.startsWith("//") ? "//" : target.startsWith("/") ? "/" : "";
    const parts = [];
    for (const part of target.slice(prefix.length).split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (parts.length && !/^[a-zA-Z]:$/.test(parts.at(-1))) parts.pop();
        else throw new Error("La ruta sale de la carpeta del proyecto.");
      } else parts.push(part);
    }
    const normalized = prefix + parts.join("/");
    const resolved = base?.includes("\\") ? normalized.replace(/\//g, "\\") : normalized;
    return this.getOpenTab(resolved)?.path || resolved;
  }

  sameFile(left, right) {
    const normalize = value => String(value || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const a = normalize(left), b = normalize(right);
    return /^(?:[a-z]:\/|\/\/)/i.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b;
  }

  getOpenTab(filePath) {
    return this.state.getTab?.(filePath) || (this.state.openTabs || []).find(tab => this.sameFile(tab.path, filePath));
  }

  async runToolCall(call, msgEl, signal = this.abortController?.signal) {
    this._inFlightTools ||= new Set();
    const pending = this.executeTrackedTool(call, msgEl, signal);
    this._inFlightTools.add(pending);
    try { return await pending; }
    finally { this._inFlightTools.delete(pending); }
  }

  mutationPaths(tool, params) {
    if (tool === "write_memory") {
      if (!/^[a-zA-Z0-9_.-]+$/.test(params.key || "")) throw new Error("La clave de memoria no es válida.");
      return [{ path: this.resolvePath(".ide/context/" + params.key + ".txt"), type: "file" }];
    }
    if (tool === "run_command") {
      return [{ path: this.state.currentFolder, type: "directory", exclude: [".git", "node_modules", ".venv", "venv"] }];
    }
    if (["insert_at_cursor", "replace_selection"].includes(tool)) {
      return [{ path: this.state.currentFile, type: "file" }];
    }
    if (!["write_file", "create_file", "append_to_file", "delete_file", "delete_directory", "create_directory", "move_file", "apply_diff", "search_replace"].includes(tool)) return [];
    const paths = [{ path: this.resolvePath(params.path || params.source), type: ["delete_directory", "create_directory"].includes(tool) ? "directory" : "file" }];
    if (params.destination) paths.push({ path: this.resolvePath(params.destination), type: "file" });
    return paths;
  }

  captureEditorState() {
    return {
      currentFile: this.state.currentFile,
      openTabs: (this.state.openTabs || []).map(tab => ({
        path: tab.path,
        content: this.getOpenTabContent(tab.path),
        saved: tab.saved,
      })),
    };
  }

  async assertReadBeforeEdit(tool, params) {
    if (!["write_file", "append_to_file", "apply_diff", "search_replace", "insert_at_cursor", "replace_selection"].includes(tool)) return;
    const filePath = this.resolvePath(params.path || this.state.currentFile);
    if (!filePath) throw new Error("No hay archivo que modificar.");
    const result = await window.api.agentReadFile(filePath);
    if (!result?.success) {
      if (result?.code === "ENOENT" && tool === "write_file") return;
      throw new Error(result?.error || "No se pudo leer el archivo existente. No se modificó.");
    }
    const read = this._readFiles?.get(filePath.replace(/\\/g, "/").toLowerCase());
    if (!read || read.turn !== this._activeTurn?.userMessageId) {
      throw new Error("Antes de modificar un archivo existente usa read_file en este turno: " + filePath + ". Conserva el contenido actual; no recrees el proyecto.");
    }
    if (tool === "write_file" && read.partial) throw new Error("Para reemplazar el archivo completo primero debes leerlo completo; para un cambio puntual usa search_replace o apply_diff.");
    const tab = this.getOpenTab(filePath);
    const current = tab?.saved === false
      ? this.getOpenTabContent(filePath)
      : result.content;
    if (!read.partial && current !== read.content) {
      throw new Error("El archivo cambió desde la lectura. Vuelve a usar read_file antes de editar: " + filePath);
    }
  }

  async prepareCheckpoint(tool, params, paths) {
    if (!paths.length) return null;
    if (!this.state.currentFolder) throw new Error("Abre una carpeta de proyecto antes de modificar archivos.");
    if (paths.some(item => !item.path)) throw new Error("La herramienta necesita una ruta de archivo o carpeta válida.");
    const meta = {
      conversationId: this.activeConversation, messageId: this._activeTurn?.userMessageId || null,
      userText: this.messages.find(item => item.id === this._activeTurn?.userMessageId)?.displayContent || "",
      editorState: this.captureEditorState(),
      commandExclusions: tool === "run_command" ? paths[0].exclude : undefined,
    };
    if (!this._currentCheckpointId) {
      for (const item of paths) {
        if (item.type === "directory") checkpointManager.stageDirectory(item.path, { exclude: item.exclude });
        else checkpointManager.stageFile(item.path);
      }
      this._currentCheckpointId = await checkpointManager.createCheckpoint("Antes de: " + this.describeAction(tool, params), meta);
      if (!this._currentCheckpointId) throw new Error("No se pudo guardar una versión anterior. La modificación fue cancelada.");
    } else {
      for (const item of paths) await checkpointManager.addToCheckpoint(this._currentCheckpointId, item.path, item.type, { exclude: item.exclude });
    }
    if (this._activeTurn) {
      this._activeTurn.checkpointId = this._currentCheckpointId;
      const user = this.messages.find(item => item.id === this._activeTurn.userMessageId);
      if (user) { user.checkpointId = this._currentCheckpointId; user.hasFileChanges = true; }
      this.attachRollbackActionToUserMessage(this._activeTurn.userMessageId, this._currentCheckpointId);
    }
    // The chat-to-checkpoint link is durable before the first byte is changed.
    await this.saveConversation();
    return this._currentCheckpointId;
  }

  async executeTrackedTool(call, msgEl, signal) {
    const isCurrent = () => !signal || (!signal.aborted && this.abortController?.signal === signal);
    if (!isCurrent()) return false;
    const tool = call.tool;
    const params = call.params && typeof call.params === "object" ? call.params : {};
    const native = call.nativeParentId ? { nativeParentId: call.nativeParentId, nativeToolIndex: call.nativeToolIndex, nativeToolName: call.nativeToolName || tool, nativeToolCallId: call.nativeToolCallId } : {};
    const report = content => this.pushInternalMessage(content, "tool", native);
    const needsConfirm = ((tool === "delete_file" || tool === "delete_directory") && this.confirmDelete) || this.shouldConfirmToolCall(tool, params);
    if (needsConfirm) {
      const accepted = await this.requestConfirmation(tool, params, this.buildToolConfirmationMessage(tool, params));
      if (!isCurrent()) return false;
      if (!accepted) {
        this.addToolStep(msgEl, "cancelled", tool, "Cancelado por el usuario");
        report('[Herramienta ' + tool + ' cancelada por el usuario]');
        return false;
      }
    }
    const step = this.addToolStep(msgEl, "running", tool, this.describeAction(tool, params));
    let checkpointId = null, paths = [], result, failure = null, mutationStarted = false, oldContent = null;
    try {
      validateToolArguments(tool, params);
      paths = this.mutationPaths(tool, params);
      if (tool === "move_file" && window.api.agentPreflightMove) {
        const ready = await window.api.agentPreflightMove(this.resolvePath(params.source), this.resolvePath(params.destination));
        if (!ready?.success) throw new Error(ready?.error || "No se puede mover a ese destino.");
        if (!isCurrent()) return false;
      }
      if (paths.length) {
        await this.assertReadBeforeEdit(tool, params);
        if (!isCurrent()) return false;
        checkpointId = await this.prepareCheckpoint(tool, params, paths);
        mutationStarted = true;
        if (!isCurrent()) return false;
        if (paths[0].type === "file") {
          const before = await window.api.agentReadFile(paths[0].path);
          oldContent = before?.success ? before.content : null;
          const tab = this.getOpenTab(paths[0].path);
          if (tab?.saved === false && before?.success && tool !== "create_file") {
            const current = this.getOpenTabContent(tab.path);
            const saved = await window.api.agentWriteFile(tab.path, current ?? tab.content);
            if (!saved?.success) throw new Error(saved?.error || "No se pudo preservar el contenido abierto.");
          }
        }
      }
      if (!isCurrent()) return false;
      mutationStarted = paths.length > 0;
      result = await this.executeTool(tool, params);
      if (result?.success === false || (typeof result === "string" && /^ERROR:/.test(result))) throw new Error(result?.error || result);
    } catch (error) { failure = error; }
    finally {
      if (checkpointId && mutationStarted) {
        try { await checkpointManager.captureAfter(checkpointId, paths); }
        catch (error) {
          failure = new Error("Se modificó el proyecto, pero falló el registro del resultado. Detén los cambios y conserva el historial: " + error.message);
          if (signal && !signal.aborted) this.stopGeneration();
        }
      }
    }
    if (failure && !isCurrent()) {
      console.error("[Nova AI] No se pudo completar el registro de cambios:", failure);
      this.showStatus?.(failure.message, "error");
    }
    if (!isCurrent()) return false;
    // Commands can modify sources even when their exit code is nonzero. A
    // previously passed check cannot validate the files after such a command.
    if (tool === "run_command" && mutationStarted && this._activeTurn?.taskState?.revision > 0) {
      this._activeTurn.taskState.recordMutation({ tool, paths });
      this.syncTaskState();
    }
    if (failure) {
      this.updateToolStep(step, "error", tool, params);
      const recovery = this.taskForTurn()?.recordToolFailure(call, failure);
      this.syncTaskState();
      if (recovery?.stop && this._activeTurn) this._activeTurn.recoveryStopped = recovery.feedback;
      report(this.buildToolFailureFeedback(tool, params, failure) + (recovery?.feedback ? "\n\n" + recovery.feedback : ""));
      return false;
    }
    let observed = "";
    if (checkpointId && paths[0]?.type === "file" && ["write_file", "create_file", "append_to_file", "apply_diff", "search_replace"].includes(tool)) {
      const after = await window.api.agentReadFile(paths[0].path);
      if (!isCurrent()) return false;
      if (after?.success) {
        if (oldContent !== null && after.content === oldContent) {
          this.updateToolStep(step, "error", tool, params);
          const recovery = this.taskForTurn()?.recordToolFailure(call, new Error("El contenido del archivo no cambió. No repitas la misma escritura."));
          this.syncTaskState();
          if (recovery?.stop && this._activeTurn) this._activeTurn.recoveryStopped = recovery.feedback;
          report('[Error en "' + tool + '"] El contenido del archivo no cambió. No afirmes que se aplicó una modificación. No repitas la misma escritura completa. Usa search_replace para modificar un bloque exacto.\nPetición original que debes completar: ' + (this._activeTurn?.userRequest || "Revisa la petición del usuario."));
          return false;
        }
        if (this._activeTurn) {
          this._activeTurn.observedEdits ||= new Map();
          const prior = this._activeTurn.observedEdits.get(paths[0].path);
          this._activeTurn.observedEdits.set(paths[0].path, { path: paths[0].path, before: prior?.before ?? oldContent ?? "", after: after.content });
          const assessment = assessRequestedEdits(this._activeTurn.userRequest, [...this._activeTurn.observedEdits.values()]);
          observed = "\nCambios observados en disco: " + describeEditEvidence(paths[0].path, oldContent ?? "", after.content);
          if (assessment.missing.length) observed += "\nLa petición todavía requiere: " + assessment.missing.join(" ") + " Continúa editando con herramientas antes de finalizar; no afirmes haber cambiado estos elementos.";
        }
        this.rememberRead(paths[0].path, after.content);
        if (step) this.renderFileDiff(step, oldContent ?? "", after.content, params.path);
        this.showEditorDiff(paths[0].path, oldContent ?? "", after.content);
        const stats = this._computeChangeStats(oldContent ?? "", after.content);
        await checkpointManager.setEntryStats(checkpointId, paths[0].path, stats.added, stats.removed);
      }
    }
    this.updateToolStep(step, "done", tool, params);
    if (paths.length && tool !== "run_command" && this._activeTurn) {
      this._activeTurn.appliedPaths ||= new Set();
      for (const item of paths) this._activeTurn.appliedPaths.add(item.path);
      this.taskForTurn().recordMutation({ tool, paths });
      this.syncTaskState();
    }
    report('[Resultado de "' + tool + '"]\n' + (typeof result === "string" ? result : JSON.stringify(result, null, 2)) + observed);
    if (isCurrent()) await this.saveConversation();
    return true;
  }

  /** Cuenta líneas añadidas/eliminadas entre dos versiones de contenido */
  _computeChangeStats(oldContent, newContent) {
    const oldLines = (oldContent || "").split("\n");
    const newLines = (newContent || "").split("\n");
    const maxLen = Math.max(oldLines.length, newLines.length);
    let added = 0,
      removed = 0;
    for (let i = 0; i < maxLen; i++) {
      const o = oldLines[i],
        n = newLines[i];
      if (o === undefined) added++;
      else if (n === undefined) removed++;
      else if (o !== n) {
        added++;
        removed++;
      }
    }
    return { added, removed };
  }

  isCodeLikeFile(filePath) {
    if (!filePath) return false;
    return /\.(js|jsx|ts|tsx|mjs|cjs|json|html|css|scss|sass|less|vue|svelte|py|java|cs|php|rb|go|rs|cpp|c|h|hpp|mdx?)$/i.test(
      filePath,
    );
  }

  collectEditorDiagnosticsSummary(filePath) {
    const ed = this.state.editorInstance;
    if (!ed || !window.monaco) return null;
    const model = ed.getModel();
    if (!model) return null;
    const currentPath = this.state.currentFile || "";
    const norm = (p) =>
      String(p || "")
        .replace(/\\/g, "/")
        .toLowerCase();
    if (filePath && norm(currentPath) !== norm(filePath)) return null;

    const markers = window.monaco.editor.getModelMarkers({
      resource: model.uri,
    });
    if (!markers.length) {
      return "Verificación automática: no se detectaron errores ni advertencias. ✓";
    }

    const summary = markers
      .slice(0, 12)
      .map((m) => {
        const sev =
          m.severity === 8 ? "ERROR" : m.severity === 4 ? "WARNING" : "INFO";
        return `[${sev}] L${m.startLineNumber}:C${m.startColumn} - ${m.message}`;
      })
      .join("\n");

    const extra =
      markers.length > 12
        ? `\n... ${markers.length - 12} diagnóstico(s) más`
        : "";
    return `Verificación automática tras editar:\n${summary}${extra}`;
  }

  buildToolFailureFeedback(tool, params, err) {
    const message = err?.message || "Error desconocido";
    const path = params?.path || params?.source || "";
    const target = path ? `\nArchivo objetivo: ${path}` : "";

    if (tool === "apply_diff") {
      return `[Error en "${tool}"]${target}\n${message}\n\nVuelve a leer el archivo y corrige el contexto del parche o usa search_replace con texto exacto. Conserva las funciones existentes; no reconstruyas el archivo por un error de parche.`;
    }

    if (tool === "search_replace") {
      return `[Error en "${tool}"]${target}\n${message}\n\nSiguiente acción recomendada: lee el archivo actual y usa el texto exacto para reemplazar, o cambia a write_file si el bloque es grande.`;
    }

    if (tool === "run_command") {
      return `[Error en "${tool}"]\nComando: ${params?.command || "(vacío)"}\nCarpeta: ${params?.cwd || this.state.currentFolder || "(sin carpeta abierta)"}\n${message}\n\nSiguiente acción recomendada: revisa el error y corrige el comando o la carpeta antes de reintentar.`;
    }

    return `[Error en "${tool}"]${target}\n${message}`;
  }

  /** Genera un diff visual simple entre oldContent y newContent */
  renderFileDiff(stepEl, oldContent, newContent, filePath) {
    const oldLines = oldContent.split("\n");
    const newLines = newContent.split("\n");
    const filename = (filePath || "").split(/[/\\]/).pop();
    const MAX = 18;

    // Calcular líneas añadidas/eliminadas (comparación posicional simple)
    const rows = [];
    const maxLen = Math.max(oldLines.length, newLines.length);
    let added = 0,
      removed = 0;

    for (let i = 0; i < maxLen; i++) {
      const o = oldLines[i],
        n = newLines[i];
      if (o === undefined) {
        rows.push({ type: "add", text: n });
        added++;
      } else if (n === undefined) {
        rows.push({ type: "del", text: o });
        removed++;
      } else if (o !== n) {
        rows.push({ type: "del", text: o });
        removed++;
        rows.push({ type: "add", text: n });
        added++;
      }
    }

    if (!rows.length) return; // sin cambios

    const shown = rows.slice(0, MAX);
    const extra = rows.length - shown.length;

    const html =
      shown
        .map(
          (r) =>
            `<div class="ai-diff-line ai-diff-line--${r.type}">${
              r.type === "add" ? "+" : "−"
            } ${escapeHtml(r.text)}</div>`,
        )
        .join("") +
      (extra > 0
        ? `<div class="ai-diff-more">… ${extra} líneas más</div>`
        : "") +
      `<div class="ai-diff-stats"><span class="ai-diff-stat-add">+${added}</span> <span class="ai-diff-stat-del">−${removed}</span></div>`;

    const el = document.createElement("div");
    el.className = "ai-file-diff";
    el.innerHTML = `<div class="ai-file-diff-name">${icon("file", 13)} ${escapeHtml(filename)}</div>${html}`;
    stepEl.appendChild(el);
    this.scrollToBottom();
  }

  /** Renderiza un diff unificado (apply_diff) directamente */
  renderParsedDiff(stepEl, diffText, filePath) {
    if (!diffText) return;
    const filename = (filePath || "").split(/[/\\]/).pop();
    const MAX = 18;
    const lines = diffText
      .split("\n")
      .filter(
        (l) =>
          (l.startsWith("+") && !l.startsWith("+++")) ||
          (l.startsWith("-") && !l.startsWith("---")),
      );
    if (!lines.length) return;

    const shown = lines.slice(0, MAX);
    const extra = lines.length - shown.length;
    let added = 0,
      removed = 0;

    const html =
      shown
        .map((l) => {
          const isAdd = l.startsWith("+");
          if (isAdd) added++;
          else removed++;
          return `<div class="ai-diff-line ai-diff-line--${isAdd ? "add" : "del"}">${
            isAdd ? "+" : "−"
          } ${escapeHtml(l.slice(1))}</div>`;
        })
        .join("") +
      (extra > 0
        ? `<div class="ai-diff-more">… ${extra} líneas más</div>`
        : "") +
      `<div class="ai-diff-stats"><span class="ai-diff-stat-add">+${added}</span> <span class="ai-diff-stat-del">−${removed}</span></div>`;

    const el = document.createElement("div");
    el.className = "ai-file-diff";
    el.innerHTML = `<div class="ai-file-diff-name">${icon("file", 13)} ${escapeHtml(filename)}</div>${html}`;
    stepEl.appendChild(el);
    this.scrollToBottom();
  }

  describeAction(tool, params) {
    const file = (params.path || params.source || "").split(/[/\\]/).pop();
    const dir = (params.directory || ".").split(/[/\\]/).pop() || ".";
    const files = (params.paths || []).length;
    const map = {
      update_plan: "Actualizando el plan de trabajo",
      read_file: `Leyendo ${file}`,
      read_multiple_files: `Leyendo ${files} archivo${files !== 1 ? "s" : ""}`,
      write_file: `Escribiendo ${file}`,
      create_file: `Creando ${file}`,
      apply_diff: `Editando ${file}`,
      search_replace: `Reemplazando en ${file}`,
      append_to_file: `Actualizando ${file}`,
      delete_file: `Eliminando ${file}`,
      delete_directory: `Eliminando carpeta ${file}`,
      move_file: `Moviendo ${file}`,
      create_directory: `Creando carpeta`,
      list_files: `Explorando ${dir}`,
      get_project_structure: "Analizando proyecto",
      search_in_files: `Buscando «${params.query || ""}»`,
      run_command: `$ ${(params.command || "").slice(0, 40)}`,
      get_diagnostics: "Verificando errores",
      get_open_file: "Leyendo editor",
      open_file: `Abriendo ${file}`,
      insert_at_cursor: "Insertando código",
      replace_selection: "Reemplazando selección",
    };
    return map[tool] || tool;
  }

  /** Actualiza un step existente al completarse (en lugar de añadir otro) */
  updateToolStep(stepEl, status, tool, params) {
    if (!stepEl) return;
    stepEl.className = `ai-tool-step ai-tool-step--${status}`;
    const indEl = stepEl.querySelector(".ai-step-ind");
    const textEl = stepEl.querySelector(".ai-step-text");
    if (!indEl || !textEl) return;

    if (status === "done") {
      indEl.innerHTML = "";
      indEl.textContent = "✓";
      const file = (params?.path || params?.source || params?.directory || "")
        .split(/[/\\]/)
        .pop();
      textEl.textContent = file || tool;
    } else if (status === "error") {
      indEl.innerHTML = "";
      indEl.textContent = "✗";
      textEl.textContent = `Error — ${(params?.path || tool || "").split(/[/\\]/).pop()}`;
    } else if (status === "cancelled") {
      indEl.innerHTML = "";
      indEl.textContent = "–";
      textEl.textContent = "Cancelado";
    }
  }

  /**
   * Muestra una tarjeta de confirmación dentro del chat y devuelve true/false.
   * La tarjeta se inyecta en #ai-messages Y se clona como overlay flotante
   * para garantizar visibilidad independientemente del scroll.
   */
  requestConfirmation(tool, params, message) {
    const signal = this.abortController?.signal;
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false, ghost;
      const icons = {
        delete_file: icon("trash"),
        delete_directory: icon("trash"),
        run_command: icon("terminal"),
        move_file: icon("arrowRight"),
      };

      // Status bar
      const statusEl = this.container.querySelector("#ai-status");
      if (statusEl) {
        statusEl.innerHTML = `<span class="ai-status-dot ai-status-dot--warn"></span>Confirma la acción para continuar`;
      }

      // 1) Tarjeta dentro del chat (para el historial visual)
      const messagesEl = this.container.querySelector("#ai-messages");
      if (messagesEl) {
        ghost = document.createElement("div");
        ghost.className = "ai-confirm-card";
        ghost.innerHTML = `
          <div class="ai-confirm-header">
            <span class="ai-confirm-icon">${icons[tool] || icon("settings")}</span>
            <span class="ai-confirm-title">Acción requerida</span>
          </div>
          <div class="ai-confirm-message">${escapeHtml(message)}</div>
        `;
        messagesEl.appendChild(ghost);
        setTimeout(() => {
          messagesEl.scrollTop = messagesEl.scrollHeight;
        }, 0);
      }

      // 2) Overlay flotante garantizado — aparece sobre la barra de input
      const contentArea = this.container.querySelector(".ai-content-area");
      const host = contentArea || this.container;

      const el = document.createElement("div");
      el.className = "ai-confirm-overlay-card ai-confirm-card--active";
      el.innerHTML = `
        <div class="ai-confirm-header">
          <span class="ai-confirm-icon">${icons[tool] || icon("settings")}</span>
          <span class="ai-confirm-title">El agente necesita tu permiso</span>
        </div>
        <div class="ai-confirm-message">${escapeHtml(message)}</div>
        <div class="ai-confirm-actions">
          <button class="ai-confirm-btn ai-confirm-allow" type="button">Permitir</button>
          <button class="ai-confirm-btn ai-confirm-deny"  type="button">Cancelar</button>
        </div>
      `;
      host.appendChild(el);

      const done = (ok) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        // Eliminar overlay
        el.remove();
        // Marcar ghost como resuelto (si existe)
        if (ghost?.classList.contains("ai-confirm-card")) {
          ghost.classList.add("ai-confirm-resolved");
          ghost
            .querySelector(".ai-confirm-message")
            .insertAdjacentHTML(
              "afterend",
              ok
                ? `<div class="ai-confirm-actions"><span class="ai-confirm-result ai-confirm-result--ok">✓ Permitido</span></div>`
                : `<div class="ai-confirm-actions"><span class="ai-confirm-result ai-confirm-result--deny">✗ Cancelado</span></div>`,
            );
        }
        if (statusEl)
          statusEl.innerHTML = signal?.aborted ? "" : `<span class="ai-status-dot"></span>Agente trabajando…`;
        resolve(ok);
      };
      const onAbort = () => done(false);

      el.querySelector(".ai-confirm-allow").addEventListener(
        "click",
        () => done(true),
        { once: true },
      );
      el.querySelector(".ai-confirm-deny").addEventListener(
        "click",
        () => done(false),
        { once: true },
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  shouldConfirmToolCall(tool, params = {}) {
    if (tool === "run_command") {
      return this.confirmCommands || hasDangerousCommand(params.command || "");
    }
    if (tool === "move_file") {
      return (
        !this.isPathInWorkspace(params.source) ||
        !this.isPathInWorkspace(params.destination)
      );
    }
    return false;
  }

  buildToolConfirmationMessage(tool, params = {}) {
    if (tool === "delete_file") {
      return `Eliminar permanentemente el archivo:\n${params.path}`;
    }
    if (tool === "delete_directory") {
      return `Eliminar la carpeta y TODO su contenido:\n${params.path}`;
    }
    if (tool === "run_command") {
      const cwd =
        params.cwd || this.state.currentFolder || "(sin carpeta abierta)";
      return `Ejecutar comando en terminal:\n$ ${params.command || "(vacío)"}\n\nCarpeta: ${cwd}`;
    }
    if (tool === "move_file") {
      return `Mover archivo:\n${params.source}\n→ ${params.destination}`;
    }
    return `Ejecutar acción: ${tool}`;
  }

  isPathInWorkspace(filePath) {
    if (!filePath) return false;
    const workspace = this.state.currentFolder;
    if (!workspace) return false;
    if (!/^([a-zA-Z]:[/\\]|\/|\\\\)/.test(filePath)) return true;
    return isPathInside(workspace, filePath);
  }

  async executeTool(tool, params) {
    // Resolver rutas relativas a absolutas (sincróno, sin IPC)
    const resolve = (p) => this.resolvePath(p);

    const allowedTools = [
      "update_plan",
      "read_file",
      "read_multiple_files",
      "write_file",
      "create_file",
      "append_to_file",
      "delete_file",
      "delete_directory",
      "create_directory",
      "move_file",
      "list_files",
      "get_project_structure",
      "search_in_files",
      "run_command",
      "get_open_file",
      "open_file",
      "insert_at_cursor",
      "replace_selection",
      "get_diagnostics",
      "write_memory",
      "read_memory",
      "apply_diff",
      "search_replace",
    ];
    if (!allowedTools.includes(tool)) {
      throw new Error(`La herramienta "${tool}" no existe. Usa una herramienta disponible: ${allowedTools.join(", ")}.`);
    }

    switch (tool) {
      case "update_plan": {
        const task = this.taskForTurn();
        if (!task) throw new Error("No hay una tarea activa que pueda planificarse.");
        task.updatePlan(params.steps, params.explanation || "");
        this._activeTurn.automaticPlan = false;
        this.syncTaskState();
        return JSON.stringify({ plan: task.plan, verification: task.verification.status });
      }
      case "read_file": {
        const fp = resolve(params.path);
        const opts = {};
        if (typeof params.start_line === "number")
          opts.startLine = params.start_line;
        if (typeof params.end_line === "number") opts.endLine = params.end_line;

        this.ensureWorkspacePath(
          fp,
          "No se puede leer fuera de la carpeta abierta.",
        );
        const r = await window.api.agentReadFile(fp, opts);
        if (!r.success) throw new Error(r.error);
        const tab = this.getOpenTab(fp);
        if (tab?.saved === false) {
          const content = this.getOpenTabContent(fp);
          const full = content ?? tab.content ?? r.content;
          if (opts.startLine || opts.endLine) {
            const lines = full.split("\n");
            r.content = lines.slice((opts.startLine || 1) - 1, opts.endLine || lines.length).join("\n");
            r.totalLines = lines.length;
            r.range = { startLine: opts.startLine || 1, endLine: Math.min(opts.endLine || lines.length, lines.length) };
          } else r.content = full;
        }
        this.rememberRead(fp, r.content, Boolean(opts.startLine || opts.endLine));

        if (opts.startLine || opts.endLine) {
          return `[Archivo: ${params.path}, Líneas ${r.range.startLine}-${r.range.endLine} de ${r.totalLines}]\n\n${r.content}`;
        }
        return r.content;
      }

      case "read_multiple_files": {
        const paths = Array.isArray(params.paths) ? params.paths : [];
        const results = [];
        for (const p of paths.slice(0, 10)) {
          // max 10 files
          const fp = resolve(p);
          try {
            this.ensureWorkspacePath(fp, "");
            const r = await window.api.agentReadFile(fp);
            if (r.success) {
              const tab = this.getOpenTab(fp);
              if (tab?.saved === false) {
                r.content = this.getOpenTabContent(tab.path) ?? r.content;
              }
              this.rememberRead(fp, r.content, r.content.length > 8000);
              const lines = r.content.split("\n").length;
              results.push(
                `\n📄 **${p}** (${lines} líneas):\n\`\`\`\n${r.content.slice(0, 8000)}\n\`\`\``,
              );
            } else {
              results.push(`\n❌ **${p}**: ${r.error}`);
            }
          } catch (e) {
            results.push(`\n❌ **${p}**: ${e.message}`);
          }
        }
        return results.join("\n\n---") || "Sin resultados.";
      }

      case "write_file": {
        const fp = resolve(params.path);
        this.ensureWorkspacePath(
          fp,
          "No se puede escribir fuera de la carpeta abierta.",
        );
        const r = await window.api.agentWriteFile(fp, params.content ?? "");
        if (!r.success) throw new Error(r.error);
        const actualPath = this.getOpenTab(r.path || fp)?.path || r.path || fp;
        this.syncEditorIfOpen(actualPath, params.content ?? "");
        if (!this.getOpenTab(actualPath)) {
          this.state.openFile(actualPath, params.content ?? "");
        }
        this.state.emit("refreshTree");
        return `Archivo guardado: ${fp}`;
      }

      // Creating is exclusive: an existing file must be read and edited.
      case "create_file": {
        const fp = resolve(params.path);
        this.ensureWorkspacePath(
          fp,
          "No se puede crear archivos fuera de la carpeta abierta.",
        );
        const r = await window.api.agentCreateFile(fp, params.content ?? "");
        if (!r.success) throw new Error(r.error);
        const actualPath = this.getOpenTab(r.path || fp)?.path || r.path || fp;
        this.syncEditorIfOpen(actualPath, params.content ?? "");
        this.state.openFile(actualPath, params.content ?? "");
        this.state.emit("refreshTree");
        return `Archivo creado: ${actualPath}`;
      }

      case "delete_file": {
        const fp = resolve(params.path);
        this.ensureWorkspacePath(
          fp,
          "No se puede eliminar fuera de la carpeta abierta.",
        );
        const r = await window.api.agentDeleteFile(fp);
        if (!r.success) throw new Error(r.error);
        this.closeTabIfOpen(r.path || fp, { recursive: true });
        this.state.emit("refreshTree");
        return `Eliminado: ${params.path}`;
      }

      case "delete_directory": {
        const fp = resolve(params.path);
        this.ensureWorkspacePath(
          fp,
          "No se puede eliminar fuera de la carpeta abierta.",
        );
        const r = await window.api.agentDeleteDirectory(fp);
        if (!r.success) throw new Error(r.error);
        this.closeTabIfOpen(r.path || fp, { recursive: true });
        this.state.emit("refreshTree");
        return `Carpeta eliminada: ${fp}`;
      }

      case "create_directory": {
        const fp = resolve(params.path);
        this.ensureWorkspacePath(
          fp,
          "No se puede crear carpetas fuera de la carpeta abierta.",
        );
        const r = await window.api.agentCreateDir(fp);
        if (!r.success) throw new Error(r.error);
        this.state.emit("refreshTree");
        return `Carpeta creada: ${fp}`;
      }

      case "move_file": {
        const source = resolve(params.source);
        const destination = resolve(params.destination);
        this.ensureWorkspacePath(
          source,
          "No se puede mover archivos fuera de la carpeta abierta.",
        );
        this.ensureWorkspacePath(
          destination,
          "No se puede mover archivos fuera de la carpeta abierta.",
        );
        // The tracked executor has already captured disk and dirty editor
        // contents. Carry unsaved buffers into the moved files after that
        // checkpoint, so both disk and editor can be restored consistently.
        for (const tab of this.tabsInPath(source)) {
          if (tab.saved !== false) continue;
          const content = this.getOpenTabContent(tab.path);
          if (typeof content !== "string") throw new Error("No se pudo conservar el contenido abierto antes de mover: " + tab.path);
          const saved = await window.api.agentWriteFile(tab.path, content);
          if (!saved?.success) throw new Error(saved?.error || "No se pudo conservar el contenido abierto antes de mover el archivo.");
          this.syncEditorIfOpen(tab.path, content);
        }
        const r = await window.api.agentMoveFile(source, destination);
        if (!r.success) throw new Error(r.error);
        this.renameTabIfOpen(r.source || source, r.path || destination);
        this.state.emit("refreshTree");
        return `Movido: ${params.source} → ${params.destination}`;
      }

      case "list_files": {
        const fp = resolve(params.directory || ".");
        this.ensureWorkspacePath(
          fp,
          "No se puede listar fuera de la carpeta abierta.",
        );
        const r = await window.api.agentListFiles(fp);
        if (!r.success) throw new Error(r.error);
        return r.files
          .map((f) => (f.isDirectory ? "📁 " : "📄 ") + f.name)
          .join("\n");
      }

      case "get_project_structure": {
        const folder = params.directory || params.path ? resolve(params.directory || params.path) : this.state.currentFolder;
        if (!folder) throw new Error("No hay carpeta de proyecto abierta.");
        const r = await window.api.agentGetProjectStructure(folder, 4);
        if (!r.success) throw new Error(r.error);
        return this.formatFileTree(r.tree);
      }

      case "search_in_files": {
        const dir = params.directory
          ? resolve(params.directory)
          : this.state.currentFolder;
        if (!dir) throw new Error("No hay carpeta abierta.");
        this.ensureWorkspacePath(
          dir,
          "No se puede buscar fuera de la carpeta abierta.",
        );
        const r = await window.api.agentSearch(params.query, dir);
        if (!r.success) throw new Error(r.error);
        if (!r.results.length) return "Sin resultados.";
        return r.results
          .map(
            (x) =>
              `${x.path}:\n  ${x.matches.map((m) => `L${m.line}: ${m.text}`).join("\n  ")}`,
          )
          .join("\n\n");
      }

      case "run_command": {
        const cwd = params.cwd ? resolve(params.cwd) : this.state.currentFolder;
        if (!cwd) throw new Error("No hay carpeta abierta.");
        this.ensureWorkspacePath(
          cwd,
          "No se pueden ejecutar comandos fuera de la carpeta abierta.",
        );
        const isServer = /^(?:npm(?:\s+run)?\s+(?:dev|start|serve|preview)|yarn\s+(?:dev|start|serve|preview)|pnpm(?:\s+run)?\s+(?:dev|start|serve|preview)|npx\s+(?:vite|serve|http-server|live-server)|vite(?:\s|$)|python3?\s+-m\s+http\.server)\b/i.test(params.command || "");
        const r = isServer && window.api.agentRunCommandLive
          ? await window.api.agentRunCommandLive(params.command, cwd, "agent-" + generateId())
          : await window.api.agentRunCommand(params.command, cwd);
        const out = [
          r.stdout && `stdout:\n${r.stdout}`,
          r.stderr && `stderr:\n${r.stderr}`,
          `exit: ${r.exitCode}`,
        ]
          .filter(Boolean)
          .join("\n");
        if (!r.success) throw new Error((r.error ? r.error + "\n" : "") + (out || "El comando falló sin salida."));
        return (r.isServer ? "Servidor iniciado" + (r.port ? " en el puerto " + r.port : "") + ".\n" : "") + (out || "El comando terminó correctamente sin salida.");
      }

      case "get_open_file":
        if (this.state.currentFile) this.rememberRead(this.state.currentFile, this.state.editorInstance?.getValue() || "");
        return {
          path: this.state.currentFile || null,
          content: this.state.editorInstance?.getValue() || "",
        };

      case "open_file": {
        const fp = resolve(params.path);
        this.ensureWorkspacePath(
          fp,
          "No se puede abrir fuera de la carpeta abierta.",
        );
        const r = await window.api.agentReadFile(fp);
        if (!r.success) throw new Error(r.error);
        this.rememberRead(fp, r.content);
        this.state.openFile(fp, r.content);
        return `Abriendo: ${fp}`;
      }

      case "insert_at_cursor": {
        const ed = this.state.editorInstance;
        if (!ed) throw new Error("No hay editor activo");
        const pos = ed.getPosition();
        ed.executeEdits("nova-ai", [
          {
            range: {
              startLineNumber: pos.lineNumber,
              startColumn: pos.column,
              endLineNumber: pos.lineNumber,
              endColumn: pos.column,
            },
            text: params.text,
          },
        ]);
        ed.focus();
        const result = await window.api.agentWriteFile(this.state.currentFile, ed.getValue());
        if (!result?.success) throw new Error(result?.error || "No se pudo guardar el cambio del editor.");
        this.syncEditorIfOpen(this.state.currentFile, ed.getValue());
        return "Texto insertado en cursor.";
      }

      case "replace_selection": {
        const ed = this.state.editorInstance;
        if (!ed) throw new Error("No hay editor activo");
        ed.executeEdits("nova-ai", [
          { range: ed.getSelection(), text: params.newText },
        ]);
        ed.focus();
        const result = await window.api.agentWriteFile(this.state.currentFile, ed.getValue());
        if (!result?.success) throw new Error(result?.error || "No se pudo guardar el cambio del editor.");
        this.syncEditorIfOpen(this.state.currentFile, ed.getValue());
        return "Selección reemplazada.";
      }

      case "get_diagnostics": {
        const ed = this.state.editorInstance;
        if (!ed || !window.monaco)
          return "No hay editor o modelo activo para obtener diagnósticos.";
        const model = ed.getModel();
        if (!model) return "No hay archivo cargado en el editor.";
        const markers = window.monaco.editor.getModelMarkers({
          resource: model.uri,
        });
        if (!markers.length)
          return "No se detectaron errores ni advertencias en el archivo actual. ✓";
        return markers
          .map((m) => {
            const sev =
              m.severity === 8
                ? "ERROR"
                : m.severity === 4
                  ? "WARNING"
                  : "INFO";
            return `[${sev}] L${m.startLineNumber}:C${m.startColumn} - ${m.message}`;
          })
          .join("\n");
      }

      case "write_memory": {
        const r = await MemoryManager.write(params.key, params.value);
        if (!r.success) throw new Error(r.error);
        return `Memoria guardada: ${params.key}`;
      }

      case "read_memory": {
        const r = await MemoryManager.read(params.key);
        if (!r.success) throw new Error(r.error);
        return r.content;
      }

      case "append_to_file": {
        const fp = resolve(params.path);
        this.ensureWorkspacePath(
          fp,
          "No se puede escribir fuera de la carpeta abierta.",
        );
        // Read existing content first
        const existing = await window.api.agentReadFile(fp);
        if (!existing.success) throw new Error(existing.error || "No se pudo leer el archivo. No se creó otro archivo en su lugar.");
        const current = existing.content || "";
        const newContent =
          current +
          (current && !current.endsWith("\n") ? "\n" : "") +
          (params.content || "");
        const r = await window.api.agentWriteFile(fp, newContent);
        if (!r.success) throw new Error(r.error);
        this.syncEditorIfOpen(fp, newContent);
        this.state.emit("refreshTree");
        return `Contenido agregado a: ${fp}`;
      }

      case "search_replace": {
        const fp = resolve(params.path);
        this.ensureWorkspacePath(
          fp,
          "No se puede editar fuera de la carpeta abierta.",
        );
        if (!params.search)
          throw new Error('search_replace requiere el parámetro "search".');
        const r = await window.api.agentSearchReplace(
          fp,
          params.search,
          params.replace ?? "",
        );
        if (!r.success)
          throw new Error(
            `search_replace falló; el archivo no fue modificado.\n${r.error}\nVuelve a leer el contexto exacto y corrige la edición.`,
          );
        this.syncEditorIfOpen(fp, r.content);
        return `✅ Reemplazo aplicado correctamente en: ${fp}`;
      }

      case "apply_diff": {
        const fp = resolve(params.path);
        this.ensureWorkspacePath(
          fp,
          "No se puede editar fuera de la carpeta abierta.",
        );
        const r = await window.api.agentApplyDiff(fp, params.diff);
        if (!r.success) {
          const current = await window.api.agentReadFile(fp);
          const fileInfo = current.success
            ? `\n\nContenido actual (${current.content.split("\n").length} líneas) — usa este contenido para write_file:\n\`\`\`\n${current.content.slice(0, 6000)}\n\`\`\``
            : "";
          throw new Error(
            `apply_diff falló: ${r.error}${fileInfo}\nCorrige el parche usando el contenido actual; conserva el resto del archivo.`,
          );
        }
        this.syncEditorIfOpen(fp, r.content);
        this.highlightDiff(fp, params.diff);
        return `Cambios aplicados con éxito en: ${fp}`;
      }

      default:
        throw new Error(
          `Herramienta desconocida: "${tool}". Disponibles: read_file, read_multiple_files, search_replace, apply_diff, write_file, create_file, append_to_file, create_directory, delete_file, move_file, list_files, get_project_structure, search_in_files, run_command, get_diagnostics, get_open_file, open_file, insert_at_cursor, replace_selection, write_memory, read_memory`,
        );
    }
  }

  getOpenTabModel(filePath) {
    const tab = this.getOpenTab(filePath);
    if (this.sameFile(this.state.currentFile, filePath)) {
      const model = this.state.editorInstance?.getModel?.();
      if (model && !model.isDisposed?.()) return model;
    }
    if (tab?.model && !tab.model.isDisposed?.()) return tab.model;
    const monaco = this.state.monacoRef;
    if (!monaco?.editor?.getModel || !monaco?.Uri?.parse) return null;
    const model = monaco.editor.getModel(monaco.Uri.parse("inmemory:///" + (tab?.path || filePath).replace(/\\/g, "/")));
    return model && !model.isDisposed?.() ? model : null;
  }

  getOpenTabContent(filePath) {
    const model = this.getOpenTabModel(filePath);
    if (model?.getValue) return model.getValue();
    if (this.sameFile(this.state.currentFile, filePath) && this.state.editorInstance?.getValue) return this.state.editorInstance.getValue();
    return this.getOpenTab(filePath)?.content;
  }

  tabsInPath(filePath, recursive = true) {
    const normalize = value => String(value || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const root = normalize(filePath);
    const windows = /^(?:[a-z]:\/|\/\/)/i.test(root);
    const compare = value => windows ? value.toLowerCase() : value;
    return (this.state.openTabs || []).filter(tab => {
      const candidate = normalize(tab.path);
      return this.sameFile(candidate, root) || (recursive && compare(candidate).startsWith(compare(root + "/")));
    });
  }

  invalidateFileReads(filePath) {
    const root = String(filePath || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    for (const key of this._readFiles?.keys?.() || []) {
      if (key === root || key.startsWith(root + "/")) this._readFiles.delete(key);
    }
  }

  syncEditorIfOpen(filePath, content) {
    const tab = this.getOpenTab(filePath);
    filePath = tab?.path || filePath;
    const model = this.getOpenTabModel(filePath);
    if (model && !model.isDisposed?.() && model.getValue?.() !== content) model.setValue(content);
    if (tab) {
      tab.content = content;
      // Monaco's content event runs synchronously and may mark the tab dirty.
      // Commit the saved state after applying the actual persisted contents.
      tab.saved = true;
      this.state.markSaved?.(filePath, content);
      this.state.emit("tabsChanged", this.state.openTabs);
    }
  }

  closeTabIfOpen(filePath, { recursive = false } = {}) {
    const tabs = this.tabsInPath(filePath, recursive);
    // closeTab may activate a neighbour. Cache every live buffer first so
    // that activating an unrelated dirty tab never replaces it with old text.
    for (const tab of this.state.openTabs || []) {
      const content = this.getOpenTabContent(tab.path);
      if (typeof content === "string") tab.content = content;
    }
    const models = tabs.map(tab => this.getOpenTabModel(tab.path));
    for (const tab of tabs) this.state.closeTab(tab.path);
    for (const model of new Set(models.filter(Boolean))) {
      if (!(this.state.openTabs || []).some(tab => this.getOpenTabModel(tab.path) === model)) model.dispose?.();
    }
    this.invalidateFileReads(filePath);
  }

  renameTabIfOpen(oldPath, newPath) {
    const tabs = this.tabsInPath(oldPath);
    const slash = value => value.replace(/\\/g, "/").replace(/\/+$/, "");
    const oldRoot = slash(oldPath), newRoot = slash(newPath);
    const current = this.state.currentFile;
    const monaco = this.state.monacoRef;
    const moved = tabs.map(tab => ({ tab, oldPath: tab.path, oldModel: this.getOpenTabModel(tab.path),
      content: this.getOpenTabContent(tab.path) ?? tab.content ?? "", saved: tab.saved,
      path: newRoot + slash(tab.path).slice(oldRoot.length) }));
    for (const entry of moved) {
      const { tab, content, oldModel } = entry;
      tab.path = newPath.includes("\\") ? entry.path.replace(/\//g, "\\") : entry.path;
      tab.content = content;
      if (monaco?.editor?.getModel && monaco?.Uri?.parse) {
        const uri = monaco.Uri.parse("inmemory:///" + tab.path.replace(/\\/g, "/"));
        let model = monaco.editor.getModel(uri);
        if (!model && monaco.editor.createModel) model = monaco.editor.createModel(content, oldModel?.getLanguageId?.() || "plaintext", uri);
        if (model && model.getValue?.() !== content) model.setValue(content);
        tab.model = model || null;
      } else tab.model = null; // A Monaco model's URI is immutable.
      if (this.sameFile(current, entry.oldPath)) this.state.currentFile = tab.path;
    }
    const active = moved.find(entry => this.sameFile(current, entry.oldPath));
    if (active) this.state.emit("fileOpened", { filePath: active.tab.path, content: active.content });
    for (const entry of moved) entry.tab.saved = entry.saved;
    for (const model of new Set(moved.map(entry => entry.oldModel).filter(Boolean))) {
      if (!(this.state.openTabs || []).some(tab => this.getOpenTabModel(tab.path) === model)) model.dispose?.();
    }
    this.invalidateFileReads(oldPath);
    this.invalidateFileReads(newPath);
    this.state.emit("tabsChanged", this.state.openTabs);
  }

  ensureWorkspacePath(targetPath, message) {
    if (!this.isPathInWorkspace(targetPath)) {
      const workspace = this.state.currentFolder || "ninguno";
      throw new Error(
        `${message}. Estas intentando acceder a: ${targetPath}. Tu espacio de trabajo permitido es: ${workspace}`,
      );
    }
  }

  // ==========================================================================
  // UI DE MENSAJES
  // ==========================================================================

  appendMessage(messageOrRole, text, streaming = false) {
    const welcome = this.container.querySelector(".ai-welcome");
    if (welcome) removeSurface(welcome);

    const messages = this.container.querySelector("#ai-messages");
    const el = document.createElement("div");
    const msg =
      typeof messageOrRole === "object"
        ? messageOrRole
        : { role: messageOrRole, content: text, displayContent: text };
    const role = msg.role;
    const displayText =
      role === "user"
        ? (msg.displayContent ?? msg.content ?? "")
        : (text ?? msg.content ?? "");

    el.className = `ai-msg ai-msg--${role}`;
    if (msg.id) el.dataset.messageId = msg.id;

    if (role === "user") {
      el.innerHTML = `
        <div class="ai-msg-bubble">
          <div class="ai-msg-content">${escapeHtml(displayText)}</div>
          <div class="ai-msg-actions"></div>
        </div>
      `;
      if (msg.checkpointId) {
        this.attachRollbackActionToUserMessage(msg.id, msg.checkpointId, el);
      }
      this.renderTaskProgress(msg, el);
    } else {
      el.innerHTML = `
        <div class="ai-msg-header">
          <div class="ai-msg-avatar">${icon("sparkles", 14)}</div>
          <span class="ai-msg-role">Nova AI</span>
        </div>
        <div class="ai-msg-bubble">
          <div class="ai-msg-content ${streaming ? "streaming" : ""}">
            ${streaming ? '<span class="ai-cursor">▋</span>' : renderMarkdown(text)}
          </div>
        </div>
        <div class="ai-tool-steps"></div>
      `;
    }

    messages.appendChild(el);
    this.scrollToBottom(true); // force: new message always scrolls
    return el;
  }

  attachRollbackActionToUserMessage(messageId, checkpointId, rootEl = null) {
    if (!messageId || !checkpointId) return;
    const el =
      rootEl ||
      this.container.querySelector(
        `.ai-msg--user[data-message-id="${messageId}"]`,
      );
    if (!el) return;
    const actions = el.querySelector(".ai-msg-actions");
    if (!actions) return;

    let btn = actions.querySelector(".ai-user-revert-btn");
    if (!btn) {
      btn = document.createElement("button");
      btn.className = "ai-user-revert-btn";
      btn.type = "button";
      actions.appendChild(btn);
    }
    const message = this.messages.find(item => item.id === messageId);
    const checkpoint = checkpointManager.getById(checkpointId);
    const restored = message?.rollbackStatus === "restored" || checkpoint?.status === "restored";
    btn.textContent = "Restaurar código";
    btn.disabled = Boolean(this._restoring || restored || !checkpoint);
    btn.title = restored
      ? "El código de este turno ya fue restaurado. El chat se conserva."
      : checkpoint
        ? "Restaurar el código anterior a este turno y sus cambios posteriores; conservar el chat."
        : "El checkpoint de este turno no está disponible; no se modificará ningún archivo.";
    if (message?.rollbackNote && !el.querySelector(".ai-rollback-note")) {
      const note = document.createElement("div");
      note.className = "ai-system-note ai-rollback-note";
      note.textContent = message.rollbackNote;
      el.appendChild(note);
    }
    btn.dataset.checkpointId = checkpointId;
    btn.onclick = async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      try { await this.rollbackToUserMessage(messageId); }
      finally {
        const current = checkpointManager.getById(checkpointId);
        btn.disabled = Boolean(this._restoring || !current || current.status === "restored" || message?.rollbackStatus === "restored");
      }
    };
  }

  updateStreamingMessage(el, text) {
    const c = el.querySelector(".ai-msg-content");
    if (!c) return;
    const messages = this.container.querySelector('#ai-messages');
    const stickToBottom = messages && messages.scrollHeight - messages.scrollTop - messages.clientHeight < 140;
    c.innerHTML =
      (text ? renderMarkdown(text, true) : "") +
      '<span class="ai-cursor">▋</span>';
    if (stickToBottom) messages.scrollTop = messages.scrollHeight;
  }

  finalizeMessage(el, text) {
    const c = el.querySelector(".ai-msg-content");
    if (!c) return;
    c.classList.remove("streaming");
    c.innerHTML = text ? renderMarkdown(text) : "";

    // Botones en bloques de código
    el.querySelectorAll(".ai-code-block").forEach((block) => {
      const code = block.querySelector("pre code")?.textContent || "";
      const actions = block.querySelector(".ai-code-actions");
      if (!actions) return;

      const btnCopy = document.createElement("button");
      btnCopy.className = "ai-code-btn";
      btnCopy.textContent = "Copiar";
      btnCopy.onclick = () => {
        navigator.clipboard.writeText(code);
        btnCopy.textContent = "✓ Copiado";
        setTimeout(() => (btnCopy.textContent = "Copiar"), 2000);
      };

      actions.append(btnCopy);
    });

    // "Ver más" si el mensaje es largo
    const bubble = el.querySelector(".ai-msg-bubble");
    if (bubble && c.scrollHeight > 500) {
      c.style.maxHeight = "500px";
      c.style.overflow = "hidden";
      const btn = document.createElement("button");
      btn.className = "ai-msg-expand-btn";
      btn.textContent = "▼ Ver más";
      btn.onclick = () => {
        const expanded = c.style.maxHeight !== "none";
        c.style.maxHeight = expanded ? "none" : "500px";
        c.style.overflow = expanded ? "visible" : "hidden";
        btn.textContent = expanded ? "▲ Ver menos" : "▼ Ver más";
        if (!expanded)
          bubble.scrollIntoView({ behavior: "smooth", block: "nearest" });
      };
      bubble.appendChild(btn);
    }

    this.scrollToBottom();
  }

  addToolStep(msgEl, status, tool, detail = "") {
    const stepsEl = msgEl.querySelector(".ai-tool-steps");
    if (!stepsEl) return;

    const step = document.createElement("div");
    step.className = `ai-tool-step ai-tool-step--${status}`;

    if (status === "running") {
      step.innerHTML = `<span class="ai-step-ind"><span class="ai-step-spinner"></span></span><span class="ai-step-text">${escapeHtml(detail)}</span>`;
    } else if (status === "done") {
      const name = detail.split(/[/\\]/).pop() || detail;
      step.innerHTML = `<span class="ai-step-ind">✓</span><span class="ai-step-text">${escapeHtml(name)}</span>`;
    } else if (status === "error") {
      step.innerHTML = `<span class="ai-step-ind">✗</span><span class="ai-step-text">${escapeHtml(detail.slice(0, 80))}</span>`;
    } else {
      step.innerHTML = `<span class="ai-step-ind">–</span><span class="ai-step-text">Cancelado</span>`;
    }

    stepsEl.appendChild(step);
    this.scrollToBottom();
    return step;
  }

  async rollbackToUserMessage(messageId) {
    if (this._restoring) return { success: false, errors: ["Ya hay una restauración en curso."] };
    const workspace = this.state.currentFolder;
    const generation = this._workspaceGeneration;
    const conversation = this.activeConversation;
    const isCurrent = () => workspace === this.state.currentFolder
      && generation === this._workspaceGeneration && conversation === this.activeConversation;
    this._restoring = true;
    let finishRestore;
    this._restoreFinished = new Promise(resolve => { finishRestore = resolve; });
    this.updateUIState?.();
    let diskRestored = false;
    try {
      if (this.isStreaming || this._pendingSend) this.stopGeneration();
      // A canceled provider may still be finishing an already-started tool.
      // Its final after-snapshot must commit before conflict preflight runs.
      while (this._inFlightTools?.size) await Promise.allSettled([...this._inFlightTools]);
      if (!isCurrent()) return { success: false, errors: ["El proyecto o la conversación cambió; no se inició la restauración."] };
      await this.ensureCheckpointStoreReady();
      if (!isCurrent()) return { success: false, errors: ["El proyecto cambió; no se inició la restauración."] };
      const dirty = (this.state.openTabs || []).filter(tab => tab.saved === false);
      if (dirty.length) {
        const error = "Guarda o descarta tus cambios sin guardar antes de restaurar código: " + dirty.map(tab => tab.path).join(", ");
        this.showStatus(error, "error");
        return { success: false, errors: [error] };
      }
      const targetIndex = this.messages.findIndex(message => message.role === "user" && message.id === messageId);
      if (targetIndex < 0) return { success: false, errors: ["No se encontró el turno que se desea restaurar."] };
      const owners = this.messages.slice(targetIndex).filter(message => message.role === "user" && message.checkpointId);
      const checkpoints = [];
      for (const message of owners) {
        const checkpoint = checkpointManager.getById(message.checkpointId);
        if (!checkpoint) throw new Error("No está disponible el checkpoint " + message.checkpointId + "; no se modificó ningún archivo.");
        if (checkpoint.status !== "restored" && message.rollbackStatus !== "restored") checkpoints.push(checkpoint);
      }
      const ids = [...new Set(checkpoints.map(checkpoint => checkpoint.id))].reverse();
      if (!ids.length) {
        this.showStatus("El código de estos turnos ya está restaurado; el chat se conserva.", "info");
        return { success: false, errors: ["No hay cambios pendientes de restaurar."] };
      }
      const result = await checkpointManager.restoreMany(ids);
      if (!isCurrent()) return result;
      if (!result.success) {
        const details = [...(result.errors || []), ...(result.conflicts || []).map(conflict =>
          typeof conflict === "string" ? conflict : `${conflict.path}: ${conflict.reason || "cambio posterior en conflicto"}`)];
        const failure = "No se restauró el código. " + details.join("\n");
        this.showStatus(failure, "error");
        this.appendSystemNote(failure);
        return result;
      }
      diskRestored = true;
      const restoredAt = new Date().toISOString();
      const note = "Código restaurado al estado anterior a este turno. Los mensajes y las respuestas del chat se conservaron.";
      for (const message of owners) if (ids.includes(message.checkpointId)) {
        message.rollbackStatus = "restored";
        message.restoredAt = restoredAt;
        message.rollbackNote = note;
      }
      // Save the factual disk result before asynchronous editor refresh, so a
      // failed read cannot erase either the conversation or restoration record.
      await this.queueConversationSave();
      if (!isCurrent()) return result;
      const editorState = checkpoints.find(checkpoint => checkpoint.meta?.editorState)?.meta.editorState;
      const changedPaths = [...new Set([
        ...(result.restored || []), ...(result.deleted || []),
        ...checkpoints.flatMap(checkpoint => (checkpoint.entries || []).map(entry => entry.path)),
      ])];
      const refreshed = await this.restoreEditorState(editorState, { changedPaths, isCurrent });
      if (!isCurrent()) return result;
      this._clearEditorDiff?.();
      this._readFiles = new Map();
      this.lastToolCallsHash = null;
      this.repetitionCount = 0;
      this.processedEarlyCalls = null;
      this._activeTurn = null;
      this._currentCheckpointId = null;
      this.state.emit("refreshTree");
      this.renderMessages();
      this.appendSystemNote(note);
      if (refreshed.errors.length) this.showStatus("Código restaurado; no se pudieron actualizar algunos editores:\n" + refreshed.errors.join("\n"), "error");
      else this.showStatus("Código restaurado. El chat se conserva.", "success");
      return result;
    } catch (error) {
      if (isCurrent()) this.showStatus((diskRestored ? "El código se restauró, pero no se pudo completar la actualización: " : "No se restauró el código: ") + error.message, "error");
      return { success: diskRestored, errors: [error.message] };
    } finally {
      this._restoring = false;
      finishRestore();
      this.updateUIState?.();
      if (isCurrent()) {
        for (const message of this.messages) if (message.role === "user" && message.checkpointId) {
          this.attachRollbackActionToUserMessage(message.id, message.checkpointId);
        }
      }
    }
  }

  async restoreEditorState(editorState, { changedPaths = [], isCurrent = () => true } = {}) {
    const errors = [];
    const unsaved = (editorState?.openTabs || []).filter(tab => tab.saved === false && typeof tab.content === "string");
    const paths = [...new Set([
      ...(this.state.openTabs || []).map(tab => tab.path), ...changedPaths, ...unsaved.map(tab => tab.path),
    ])].filter(Boolean);
    const getModel = filePath => {
      const tab = this.state.getTab(filePath);
      if (tab?.model && !tab.model.isDisposed?.()) return tab.model;
      if (filePath === this.state.currentFile) return this.state.editorInstance?.getModel?.();
      const monaco = this.state.monacoRef;
      return monaco?.editor?.getModel?.(monaco.Uri.parse("inmemory:///" + filePath.replace(/\\/g, "/")));
    };
    const setContent = (filePath, content, saved) => {
      const tab = this.state.getTab(filePath);
      if (!tab) return;
      const model = getModel(filePath);
      if (model && model.getValue?.() !== content) model.setValue(content);
      tab.content = content;
      if (saved) {
        tab.saved = true;
        this.state.markSaved?.(filePath, content);
      } else {
        // Let markDirty publish the tab's unsaved indicator after model events.
        tab.saved = true;
        this.state.markDirty(filePath);
      }
    };
    for (const filePath of paths) {
      if (!isCurrent()) return { errors };
      try {
        this.ensureWorkspacePath(filePath, "No se puede actualizar un editor fuera del proyecto");
        const response = await window.api.agentReadFile(filePath);
        if (!isCurrent()) return { errors };
        const tab = this.state.getTab(filePath);
        if (tab?.saved === false) {
          errors.push(filePath + ": se conservaron cambios sin guardar realizados durante la restauración.");
          continue;
        }
        if (response?.success && typeof response.content === "string") setContent(filePath, response.content, true);
        else if (response?.code === "ENOENT" || /\bENOENT\b/.test(response?.error || "")) this.closeTabIfOpen(filePath);
        else if (!tab && (["EISDIR", "NOT_A_FILE", "BINARY_FILE"].includes(response?.code) || /\bEISDIR\b/.test(response?.error || ""))) continue;
        else errors.push(filePath + ": " + (response?.error || "No se pudo leer el archivo restaurado."));
      } catch (error) {
        if (!isCurrent()) return { errors };
        if (error.code === "ENOENT" || /\bENOENT\b/.test(error.message)) this.closeTabIfOpen(filePath);
        else errors.push(filePath + ": " + error.message);
      }
    }
    for (const original of unsaved) {
      if (!isCurrent()) return { errors };
      try {
        this.ensureWorkspacePath(original.path, "No se puede recuperar un buffer fuera del proyecto");
        const existing = this.state.getTab(original.path);
        if (existing?.saved === false) continue; // Preserve newer user typing.
        if (!existing) this.state.openFile(original.path, original.content);
        setContent(original.path, original.content, false);
      } catch (error) { errors.push(original.path + ": " + error.message); }
    }
    if (isCurrent()) this.state.emit("tabsChanged", this.state.openTabs);
    return { errors };
  }

  renderMessages() {
    const messagesEl = this.container.querySelector("#ai-messages");
    if (!messagesEl) return;
    messagesEl.innerHTML = "";

    if (!this.messages.length) {
      messagesEl.innerHTML = this.renderWelcome();
      return;
    }

    this.messages.forEach((msg) => {
      if (msg.role === "user") {
        this.appendMessage(msg);
      } else if (msg.role === "assistant") {
        const el = this.appendMessage(msg);
        this.finalizeMessage(el, msg.displayContent || this.stripToolCalls(msg.content));
      } else if (msg.role === "system" && msg.restoration) {
        this.appendSystemNote(msg.content);
      }
    });
    this.updateTokenCount();
  }

  appendSystemNote(msg) {
    const messages = this.container.querySelector("#ai-messages");
    const el = document.createElement("div");
    el.className = "ai-system-note";
    el.textContent = msg;
    messages.appendChild(el);
    this.scrollToBottom();
  }

  scrollToBottom(force = false) {
    const c = this.container.querySelector("#ai-messages");
    if (!c) return;
    // Only auto-scroll if user is already within 140px of the bottom,
    // so they can scroll up to read without the view jumping back down.
    const nearBottom = c.scrollHeight - c.scrollTop - c.clientHeight < 140;
    if (force || nearBottom) c.scrollTop = c.scrollHeight;
  }

  updateTokenCount() {
    const el = this.container.querySelector("#ai-token-count");
    if (!el) return;
    const tokens = estimateTokens(this.messages);
    const limit = 32000;
    const percent = Math.round((tokens / limit) * 100);
    el.textContent = `${tokens.toLocaleString()} tokens (${percent}%)`;

    if (percent > 85) el.style.color = "var(--error)";
    else if (percent > 65) el.style.color = "var(--warning)";
    else el.style.color = "var(--text-tertiary)";
  }

  async summarizeOldContext(isCurrent = () => true) {
    if (this._contextSummary?.throughCount >= this.messages.length - 10) return;
    this.appendSystemNote("Resumiendo contexto; el historial completo se conserva.");
    const toSummarize = this.messages.slice(0, -10);

    const summaryPrompt = [
      {
        role: "system",
        content:
          "Resume esta conversación de forma muy concisa, manteniendo solo los hechos clave y decisiones técnicas importantes.",
      },
      {
        role: "user",
        content: JSON.stringify(toSummarize),
      },
    ];

    let summary = "";
    try {
      const res = await this.chat(summaryPrompt);
      if (!isCurrent()) return;
      summary = res || "Resumen no disponible.";

      this._contextSummary = { content: summary, throughCount: toSummarize.length };
      await this.saveConversation();
    } catch (err) {
      console.warn("Error summarizing context:", err);
    }
  }

  appendSystemNote(text) {
    const messages = this.container.querySelector("#ai-messages");
    if (!messages) return;
    const el = document.createElement("div");
    el.className = "ai-system-note";
    el.innerHTML = `<span>${escapeHtml(text)}</span>`;
    messages.appendChild(el);
    this.scrollToBottom();
  }

  // ==========================================================================
  // HISTORIAL
  // ==========================================================================

  loadConversations() {
    try {
      const raw = JSON.parse(localStorage.getItem("ide_chat_history") || "[]");
      const workspace = this.state.currentFolder || null;
      return Array.isArray(raw) ? raw.filter(conv => (conv.workspace || null) === workspace).map(conv => ({
        ...conv, messages: this.normalizeStoredMessages(conv.messages || []),
      })) : [];
    } catch { return []; }
  }

  async saveConversations() {
    const workspace = this.state.currentFolder;
    if (workspace && window.api.agentHistorySaveConversation) {
      for (const conversation of this.conversations) {
        await window.api.agentHistorySaveConversation(workspace, conversation);
      }
    } else {
      localStorage.setItem("ide_chat_history", JSON.stringify(this.conversations));
    }
  }

  async saveConversation() {
    if (!this.messages.length || this._deletingConversationIds?.has(this.activeConversation)) return;
    const workspace = this._conversationWorkspace === undefined ? this.state.currentFolder || null : this._conversationWorkspace;
    const firstUser = this.messages.find(message => message.role === "user");
    const title = String(firstUser?.displayContent || firstUser?.content || "Sin título").slice(0, 80);
    this.activeConversation ||= generateId();
    const conversation = JSON.parse(JSON.stringify({
      id: this.activeConversation, title, workspace,
      date: new Date().toISOString(), messages: this.messages,
      model: this.activeModel, provider: this.provider, mode: this.mode,
      contextSummary: this._contextSummary || null,
    }));
    this.conversations ||= [];
    const index = this.conversations.findIndex(item => item.id === conversation.id);
    if (index >= 0) this.conversations[index] = conversation;
    else this.conversations.unshift(conversation);
    const commit = async () => {
      if (workspace && window.api.agentHistorySaveConversation) {
        await window.api.agentHistorySaveConversation(workspace, conversation);
      } else if (!workspace) {
        localStorage.setItem("ide_chat_history", JSON.stringify(this.conversations));
      } else {
        throw new Error("El historial persistente no está disponible. Reinicia NVCode antes de modificar el proyecto.");
      }
    };
    const pending = (this._conversationSaveQueue || Promise.resolve()).catch(() => {}).then(commit);
    this._conversationSaveQueue = pending;
    return pending;
  }

  queueConversationSave() {
    const pending = this.saveConversation();
    pending?.catch(error => {
      console.error("[Nova AI] No se pudo guardar la conversación:", error);
      this.showStatus?.("No se pudo guardar el historial: " + error.message, "error");
    });
    return pending;
  }

  async loadConversation(id) {
    if (this._restoring || this._deletingConversationIds?.has(id)) return;
    if (!this.conversations.some(item => item.id === id)) return;
    const navigation = {};
    this._conversationNavigation = navigation;
    const workspace = this.state.currentFolder;
    const generation = this._workspaceGeneration;
    const isCurrent = () => this._conversationNavigation === navigation &&
      workspace === this.state.currentFolder && generation === this._workspaceGeneration;
    try {
    if (this.isStreaming || this._pendingSend) this.stopGeneration();
    this._activeTurn = null;
    await Promise.allSettled([...(this._inFlightTools || [])]);
    if (!isCurrent()) return;
    await this.saveConversation();
    if (!isCurrent()) return;
    // Saving replaces the stored record with the latest partial response.
    // Resolve it after the drain/save, never from a stale pre-await object.
    const conversation = this.conversations.find(item => item.id === id);
    if (!conversation || this._deletingConversationIds?.has(id)) return;
    this._activeTurn = null;
    this._currentCheckpointId = null;
    this._readFiles = new Map();
    this.activeConversation = id;
    this.messages = this.normalizeStoredMessages(JSON.parse(JSON.stringify(conversation.messages || [])));
    this.activeModel = conversation.model || this.activeModel;
    this.provider = conversation.provider || "ollama";
    this.mode = conversation.mode || this.mode;
    this._contextSummary = conversation.contextSummary || null;
    this.renderMessages();
    const provider = this.container.querySelector("#ai-provider-select");
    const model = this.container.querySelector("#ai-model-select");
    if (provider) provider.value = this.provider;
    if (model) model.value = this.activeModel;
    this.updateBadge();
    this.switchTab("agent");
    } finally {
      if (this._conversationNavigation === navigation) this._conversationNavigation = null;
    }
  }

  async deleteConversation(id) {
    if (this._restoring || this._conversationDeletion) return;
    const workspace = this.state.currentFolder;
    const deletion = {};
    this._conversationDeletion = deletion;
    this._deletingConversationIds ||= new Set();
    this._deletingConversationIds.add(id);
    try {
    if (this.activeConversation === id) {
      this._conversationNavigation = null;
      if (this.isStreaming || this._pendingSend) this.stopGeneration();
      this._activeTurn = null;
      await Promise.allSettled([...(this._inFlightTools || [])]);
      await this.saveConversation();
    }
    await this._conversationSaveQueue;
    if (workspace) await window.api.agentHistoryDeleteConversation(workspace, id);
    if (workspace !== this.state.currentFolder) return;
    this.conversations = this.conversations.filter(item => item.id !== id);
    if (this.activeConversation === id) {
      this.messages = [];
      this.activeConversation = null;
      this.newConversation();
    } else {
      const list = this.container.querySelector("#ai-history-list");
      if (list) list.innerHTML = this.renderHistoryList();
    }
    if (!this.state.currentFolder) await this.saveConversations();
    } finally {
      this._deletingConversationIds.delete(id);
      if (this._conversationDeletion === deletion) this._conversationDeletion = null;
    }
  }

  newConversation() {
    if (this._restoring) return;
    this._conversationNavigation = null;
    if (this.messages.length) this.queueConversationSave();
    if (this.isStreaming || this._pendingSend) this.stopGeneration();
    this._toolDrain = Promise.allSettled([...(this._inFlightTools || [])]);
    this.messages = [];
    this.activeConversation = null;
    this.pendingContext = null;
    this.processedEarlyCalls = null;
    this.lastToolCallsHash = null;
    this.repetitionCount = 0;
    this._activeTurn = null;
    this._currentCheckpointId = null;
    this._readFiles = new Map();
    this._contextSummary = null;
    this.container.querySelector("#ai-messages").innerHTML = this.renderWelcome();
    this.updateContextDisplay();
    this.container.querySelectorAll(".ai-suggestion-btn").forEach(button =>
      button.addEventListener("click", () => {
        this.container.querySelector("#ai-input").value = button.dataset.prompt;
        this.handleSend();
      }),
    );
    this.switchTab(this.activeTab === "history" ? "agent" : this.activeTab);
  }

  saveSession() { return this.saveConversation(); }

  async loadSession(generation = this._workspaceGeneration) {
    const workspace = this.state.currentFolder || null;
    this._conversationWorkspace = workspace;
    await this.ensureCheckpointStoreReady();
    if (generation !== this._workspaceGeneration || workspace !== (this.state.currentFolder || null)) return;
    if (!workspace) {
      this.conversations = this.loadConversations();
      return;
    }
    const stored = await window.api.agentHistoryLoad(workspace);
    if (generation !== this._workspaceGeneration || workspace !== this.state.currentFolder) return;
    this.conversations = (stored.conversations || []).map(conversation => ({
      ...conversation, messages: this.normalizeStoredMessages(conversation.messages || []),
    })).sort((a, b) => Date.parse(b.date || b.updatedAt || 0) - Date.parse(a.date || a.updatedAt || 0));
    for (const legacy of this.loadConversations()) {
      if (!this.conversations.some(item => item.id === legacy.id)) {
        await window.api.agentHistorySaveConversation(workspace, legacy);
        this.conversations.push(legacy);
      }
    }
    const latest = this.conversations[0];
    if (latest) {
      this.activeConversation = latest.id;
      this.messages = JSON.parse(JSON.stringify(latest.messages));
      for (const message of this.messages) {
        if (message.status === "running" || message.status === "streaming") message.status = "interrupted";
      }
      this.activeModel = latest.model || this.activeModel;
      this.provider = latest.provider || this.provider;
      this.mode = latest.mode || this.mode;
      this._contextSummary = latest.contextSummary || null;
      this.renderMessages();
      this.updateBadge();
    }
    const list = this.container.querySelector("#ai-history-list");
    if (list) list.innerHTML = this.renderHistoryList();
    await this.detectProjectType();
  }

  // ==========================================================================
  // UI HELPERS
  // ==========================================================================

  updateUIState() {
    const sendBtn = this.container.querySelector("#ai-btn-send");
    const stopBtn = this.container.querySelector("#ai-btn-stop");
    const status = this.container.querySelector("#ai-status");

    if (this.isStreaming) {
      setSurfaceVisible(sendBtn, false, { display: 'flex', distance: 3 });
      setSurfaceVisible(stopBtn, true, { display: 'flex', distance: 3 });
      const iter = this._streamIteration || 0;
      const maxIterations = this.state.settings?.maxIterations || 25;
      const iterText = iter > 0 ? ` (paso ${iter}/${maxIterations})` : "";
      status.innerHTML = this._activeTurn?.phase === "verification" ? `<span class="ai-status-dot"></span>Comprobando los cambios…` : `<span class="ai-status-dot"></span>Agente trabajando${iterText}...`;
    } else {
      setSurfaceVisible(sendBtn, true, { display: 'flex', distance: 3 });
      setSurfaceVisible(stopBtn, false, { display: 'flex', distance: 3 });
      status.innerHTML = "";
    }

    this.updateBadge();
  }

  updateBadge() {
    this.state.aiModel = this.activeModel;
    this.state.aiProvider = this.provider;
    const badge = this.container.querySelector("#ai-model-badge");
    if (badge) {
      badge.textContent = this.activeModel;
      badge.title = `Modelo: ${this.activeModel}. Cambiar modelo`;
      badge.setAttribute("aria-label", `Cambiar modelo. Modelo actual: ${this.activeModel}`);
    }
    this.state.emit('aiModelChanged', this.activeModel);
  }

  _showServerPreview(stepEl, port, reqId) {
    if (!stepEl || !port) return;
    const url = `http://localhost:${port}`;

    const wrap = document.createElement("div");
    wrap.className = "ai-server-preview";
    wrap.innerHTML = `
      <div class="ai-server-bar">
        <span class="ai-server-dot"></span>
        <span class="ai-server-url">${escapeHtml(url)}</span>
        <div class="ai-server-actions">
          <button class="ai-server-btn" data-a="reload" title="Recargar">↻</button>
          <button class="ai-server-btn" data-a="open" title="Abrir en navegador">⤢</button>
          <button class="ai-server-btn ai-server-btn--stop" data-a="stop" title="Detener">■</button>
        </div>
      </div>
      <iframe class="ai-server-frame" src="${escapeHtml(url)}" sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-modals"></iframe>
    `;

    const frame = wrap.querySelector(".ai-server-frame");
    wrap.querySelector('[data-a="reload"]').onclick = () => {
      frame.src = frame.src;
    };
    wrap.querySelector('[data-a="open"]').onclick = () => {
      window.api.openExternal?.(url);
    };
    wrap.querySelector('[data-a="stop"]').onclick = async () => {
      await window.api.killServer?.(reqId);
      wrap.remove();
    };

    stepEl.appendChild(wrap);
    this.scrollToBottom();
  }

  showStatus(msg, type = "info") {
    const status = this.container.querySelector("#ai-status");
    if (!status) return;
    status.textContent = msg;
    status.className = `ai-status ai-status--${type}`;
    setTimeout(() => {
      status.textContent = "";
      status.className = "ai-status";
    }, 3000);
  }

  // ==========================================================================
  // EDITOR DIFF (Cursor-style inline diff with Accept / Reject)
  // ==========================================================================

  /** Entry point: opens file, applies decorations, shows Accept/Reject bar */
  showEditorDiff(filePath, oldContent, newContent) {
    this.state.openFile(filePath, newContent);
    // 300ms: let Monaco finish setting the model and rendering before decorating
    setTimeout(
      () => this._applyEditorDiffDecorations(filePath, oldContent, newContent),
      300,
    );
  }

  /**
   * LCS-based line diff → [{type:'eq'|'add'|'del', text}]
   * Capped at MAX lines to stay fast.
   */
  _computeLineDiff(oldLines, newLines) {
    const MAX = 600;
    const ol = oldLines.slice(0, MAX);
    const nl = newLines.slice(0, MAX);
    const m = ol.length,
      n = nl.length;

    // Build DP table (backward)
    const dp = [];
    for (let i = 0; i <= m; i++) dp[i] = new Int32Array(n + 1);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] =
          ol[i] === nl[j]
            ? dp[i + 1][j + 1] + 1
            : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }

    const ops = [];
    let i = 0,
      j = 0;
    while (i < m && j < n) {
      if (ol[i] === nl[j]) {
        ops.push({ type: "eq", text: nl[j] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: "del", text: ol[i] });
        i++;
      } else {
        ops.push({ type: "add", text: nl[j] });
        j++;
      }
    }
    while (i < m) ops.push({ type: "del", text: ol[i++] });
    while (j < n) ops.push({ type: "add", text: nl[j++] });
    // Lines beyond MAX treated as additions
    for (let k = MAX; k < newLines.length; k++)
      ops.push({ type: "add", text: newLines[k] });
    return ops;
  }

  _applyEditorDiffDecorations(filePath, oldContent, newContent) {
    const editor = this.state.editorInstance;
    if (!editor) return;
    // Normalize slashes for cross-platform path comparison
    const norm = (p) => (p || "").replace(/\\/g, "/").toLowerCase();
    if (norm(this.state.currentFile) !== norm(filePath)) return;
    const model = editor.getModel();
    if (!model) return;

    const oldLines = oldContent === "" ? [] : oldContent.split("\n");
    const newLines = newContent === "" ? [] : newContent.split("\n");
    const ops = this._computeLineDiff(oldLines, newLines);

    const decorations = [];
    const deletedMarkers = [];
    // Each entry: { afterLine (0=before line 1), texts[] }
    const delZones = [];
    const lineCount = Math.max(model.getLineCount(), 1);
    const minimapInline = window.monaco?.editor?.MinimapPosition?.Inline ?? 1;
    const overviewLeft = window.monaco?.editor?.OverviewRulerLane?.Left ?? 1;

    let newLine = 0; // 1-based current position in new content
    let pendingDels = [];

    const flushDels = () => {
      if (pendingDels.length) {
        delZones.push({ afterLine: newLine, texts: [...pendingDels] });
        deletedMarkers.push({
          line: Math.min(Math.max(newLine || 1, 1), lineCount),
          count: pendingDels.length,
        });
        pendingDels = [];
      }
    };

    for (const op of ops) {
      if (op.type === "del") {
        pendingDels.push(op.text);
      } else if (op.type === "eq") {
        flushDels();
        newLine++;
      } else {
        // add
        flushDels();
        newLine++;
        decorations.push({
          range: new window.monaco.Range(newLine, 1, newLine, 1),
          options: {
            isWholeLine: true,
            className: "editor-diff-line-add",
            glyphMarginClassName: "editor-diff-glyph-add",
            minimap: { color: "#2ea043cc", position: minimapInline },
            overviewRuler: { color: "#2ea043cc", position: overviewLeft },
          },
        });
      }
    }
    flushDels(); // trailing deletions

    for (const marker of deletedMarkers) {
      decorations.push({
        range: new window.monaco.Range(marker.line, 1, marker.line, 1),
        options: {
          isWholeLine: false,
          className: "editor-diff-line-del-anchor",
          minimap: { color: "#f85149cc", position: minimapInline },
          overviewRuler: { color: "#f85149cc", position: overviewLeft },
        },
      });
    }

    // Apply line decorations
    if (this._editorDiffDecos) {
      this._editorDiffDecos = editor.deltaDecorations(
        this._editorDiffDecos,
        decorations,
      );
    } else {
      this._editorDiffDecos = editor.deltaDecorations([], decorations);
    }

    // Apply view zones for deleted lines (red ghost lines)
    this._applyDiffZones(editor, delZones);

    // Count real adds/dels for the bar stats
    let added = 0,
      removed = 0;
    for (const op of ops) {
      if (op.type === "add") added++;
      else if (op.type === "del") removed++;
    }
    this._showDiffBar(filePath, oldContent, added, removed);
  }

  _applyDiffZones(editor, delZones) {
    // Remove old zones
    if (this._editorDiffZones && this._editorDiffZones.length) {
      editor.changeViewZones((acc) => {
        this._editorDiffZones.forEach((id) => acc.removeZone(id));
      });
    }
    this._editorDiffZones = [];
    if (!delZones.length) return;

    // Safe fallbacks — EditorOption enum keys may not survive minification
    let contentLeft = 60,
      lineHeight = 19,
      fontSize = 13;
    let fontFamily = "Menlo, Monaco, Consolas, 'Courier New', monospace";
    try {
      contentLeft = editor.getLayoutInfo().contentLeft || 60;
    } catch {}
    try {
      const EO = window.monaco?.editor?.EditorOption;
      if (EO) {
        const lh = editor.getOption(EO.lineHeight);
        if (lh > 0) lineHeight = lh;
        const fs = editor.getOption(EO.fontSize);
        if (fs > 0) fontSize = fs;
        const ff = editor.getOption(EO.fontFamily);
        if (ff) fontFamily = ff;
      }
    } catch {}

    editor.changeViewZones((acc) => {
      for (const { afterLine, texts } of delZones) {
        for (const text of texts) {
          // Content area node (the red line)
          const domNode = document.createElement("div");
          domNode.className = "editor-diff-del-zone";
          domNode.style.height = lineHeight + "px";
          domNode.style.lineHeight = lineHeight + "px";
          domNode.style.paddingLeft = contentLeft + "px";
          domNode.style.fontSize = fontSize + "px";
          domNode.style.fontFamily = fontFamily;

          const inner = document.createElement("span");
          inner.className = "editor-diff-del-zone-text";
          inner.textContent = text;
          domNode.appendChild(inner);

          // Gutter node (shows the − glyph)
          const marginDom = document.createElement("div");
          marginDom.className = "editor-diff-del-glyph";
          marginDom.style.height = lineHeight + "px";
          marginDom.style.lineHeight = lineHeight + "px";

          const zoneId = acc.addZone({
            afterLineNumber: afterLine,
            heightInLines: 1,
            domNode,
            marginDomNode: marginDom,
          });
          this._editorDiffZones.push(zoneId);
        }
      }
    });
  }

  _showDiffBar(filePath, oldContent, added, removed) {
    this._removeDiffBar();
    const wrap = document.getElementById("editor-wrap");
    if (!wrap) return;

    const filename = filePath.split(/[/\\]/).pop();
    const owner = [...this.messages].reverse().find(message => message.role === "user"
      && message.checkpointId === this._currentCheckpointId)
      || [...this.messages].reverse().find(message => message.role === "user" && message.checkpointId
        && checkpointManager.getById(message.checkpointId)?.entries?.some(entry => entry.path === filePath));
    const ownerId = owner?.id;
    const workspace = this.state.currentFolder;
    const conversation = this.activeConversation;
    const bar = document.createElement("div");
    bar.className = "editor-diff-bar";
    bar.innerHTML = `
      <div class="editor-diff-bar-info">
        <span class="editor-diff-bar-file">${icon("file", 14)} ${escapeHtml(filename)}</span>
        <span class="editor-diff-stat-add">+${added}</span>
        <span class="editor-diff-stat-del">−${removed}</span>
      </div>
      <div class="editor-diff-bar-actions">
        <button class="editor-diff-btn editor-diff-btn--accept">✓ Aceptar</button>
        <button class="editor-diff-btn editor-diff-btn--reject">✕ Rechazar</button>
      </div>
    `;

    bar.querySelector(".editor-diff-btn--accept").onclick = () =>
      this._clearEditorDiff();

    bar.querySelector(".editor-diff-btn--reject").onclick = async () => {
      if (!ownerId || workspace !== this.state.currentFolder || conversation !== this.activeConversation) {
        this.showStatus("No hay un checkpoint disponible para rechazar este cambio con seguridad. El archivo y el chat se conservaron.", "error");
        return;
      }
      const result = await this.rollbackToUserMessage(ownerId);
      if (result?.success && workspace === this.state.currentFolder && conversation === this.activeConversation) this._clearEditorDiff();
    };

    wrap.appendChild(bar);
    this._diffBar = bar;
    this._diffBarFile = filePath;
  }

  _removeDiffBar() {
    if (this._diffBar) {
      this._diffBar.remove();
      this._diffBar = null;
      this._diffBarFile = null;
    }
  }

  _clearEditorDiff() {
    const editor = this.state.editorInstance;
    if (editor) {
      if (this._editorDiffDecos) {
        this._editorDiffDecos = editor.deltaDecorations(
          this._editorDiffDecos,
          [],
        );
      }
      if (this._editorDiffZones && this._editorDiffZones.length) {
        editor.changeViewZones((acc) => {
          this._editorDiffZones.forEach((id) => acc.removeZone(id));
        });
      }
    }
    this._editorDiffDecos = null;
    this._editorDiffZones = [];
    this._removeDiffBar();
  }

  highlightDiff(filePath, diffText) {
    const editor = this.state.editorInstance;
    if (!editor || this.state.currentFile !== filePath) return;

    const model = editor.getModel();
    if (!model) return;

    // Analizar el diff para encontrar líneas añadidas/eliminadas
    const lines = diffText.split("\n");
    const decorations = [];
    let currentLine = 0;

    // Nota: Esto es una simplificación. Un parseo real de diff sería mejor.
    // Buscamos líneas que empiecen con + o - (evitando las de metadatos)
    lines.forEach((line) => {
      if (line.startsWith("@@")) {
        const match = line.match(/\+(\d+)/);
        if (match) currentLine = parseInt(match[1]) - 1;
      } else if (line.startsWith("+") && !line.startsWith("+++")) {
        currentLine++;
        decorations.push({
          range: new window.monaco.Range(currentLine, 1, currentLine, 1),
          options: {
            isWholeLine: true,
            className: "ai-diff-line-added",
            linesDecorationsClassName: "ai-diff-gutter-added",
          },
        });
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        // Para eliminaciones, resaltamos la línea actual o la siguiente
        decorations.push({
          range: new window.monaco.Range(
            currentLine + 1,
            1,
            currentLine + 1,
            1,
          ),
          options: {
            isWholeLine: true,
            className: "ai-diff-line-removed",
            linesDecorationsClassName: "ai-diff-gutter-removed",
          },
        });
      } else if (!line.startsWith("\\")) {
        currentLine++;
      }
    });

    const oldDecorations = this.lastDecorations || [];
    this.lastDecorations = editor.deltaDecorations(oldDecorations, decorations);

    // Limpiar después de 5 segundos
    setTimeout(() => {
      this.lastDecorations = editor.deltaDecorations(this.lastDecorations, []);
    }, 5000);
  }
}

// ============================================================================
// FACTORY
// ============================================================================

export function createAIAgent(container, state) {
  const agent = new AIAgent({ container, state }).mount();
  container.__nvcodeAgent = agent;
  return agent;
}
