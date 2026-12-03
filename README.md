<div align="center">
  <img src="https://raw.githubusercontent.com/microsoft/vscode-icons/master/icons/dark/file_type_vscode.svg" width="80" height="80" alt="NVCode Logo">
  <h1>NVCode</h1>
  <p><strong>El IDE potenciado por IA</strong></p>
  <p><em>Ligero, Rápido y Totalmente Agentic</em></p>
</div>

---

## 🚀 Instalación Rápida

1. **Instalar dependencias**:
   ```bash
   npm install
   ```
2. **Preparar la IA (Ollama)**:
   ```bash
   ollama serve
   ollama pull deepseek-coder:base # o tu modelo preferido
   ```
3. **Iniciar**:
   ```bash
   npm run dev
   ```

---

## 🔥 Características Destacadas

### 🧠 NVCode Intelligence (Agente Pro)
El agente trabaja sobre el proyecto abierto y conserva un historial por conversación:
- **Edición directa**: Lee, crea, modifica, mueve y elimina archivos y carpetas con herramientas del proyecto; los cambios se sincronizan con el editor.
- **Plan y comprobaciones**: Guarda los pasos de cada solicitud y muestra los comandos ejecutados, su salida y su resultado dentro del chat.
- **Verificación real**: Detecta los scripts de tipos, pruebas y compilación de proyectos Node. Para JavaScript sin scripts, puede comprobar la sintaxis. Solicita autorización para ejecutar comandos según la configuración del agente.
- **Reparación limitada**: Devuelve los errores reales al modelo para que corrija y vuelva a comprobar. Permite hasta dos intentos de reparación de pruebas fallidas y detiene errores de herramientas repetidos.
- **Restaurar cambios**: Los checkpoints permiten recuperar los archivos anteriores a una solicitud conservando los mensajes. Los cambios posteriores que entren en conflicto bloquean la restauración.

La calidad de las modificaciones depende del modelo seleccionado. Si faltan dependencias o no hay comprobaciones compatibles, el resultado queda **sin comprobar**; una prueba aprobada tampoco garantiza que el diseño o la funcionalidad solicitada sean correctos. La verificación automática no instala dependencias ni ejecuta servidores de desarrollo.

### ⏪ Sistema de Deshacer/Rehacer Profesional
No pierdas ni una línea de código:
- **Undo por Frase**: Agrupación inteligente basada en puntuación y tiempo.
- **Visual History Timeline**: Explora todos los estados pasados (`Ctrl+Alt+Z`).
- **Historial Persistente**: Se guardan hasta 5,000 estados por archivo en disco.
- **Branching**: Navega entre diferentes ramas de cambios sin perder el trabajo futuro.

### ⚡ Automatización & Formateo
- **Auto-Formateo con Tab**: Pulsa `Tab` y NVCode arreglará la indentación y estilo de la línea automáticamente.
- **Formateador Nativo**: Soporte completo para JS, HTML y CSS mediante `Shift + Alt + F`.
- **Integración Live Server**: Haz clic derecho en un archivo HTML o usa el botón de la barra de estado para previsualizar cambios al instante en el puerto 5500.

### 🖥️ Terminal Inteligente
- **Detección de URLs**: Si ejecutas `npm run dev`, NVCode detecta la URL y abre el navegador por ti.
- **Enlaces Clickeables**: Abre cualquier enlace de la terminal directamente en tu navegador instalado.
- **Layout Adaptativo**: Ajuste perfecto de resolución al redimensionar paneles.

### 🛒 Marketplace Restaurado
- Conexión completa con el ecosistema de extensiones. Búsqueda fiable, metadatos y carga de iconos corregida.

---

## ⌨️ Atajos de Teclado Esenciales

| Teclas | Acción |
| :--- | :--- |
| `Ctrl + L` | Enviar código al chat IA |
| `Ctrl + K` | Edición inline ultra-rápida |
| `Ctrl + Alt + Z` | Abrir Línea de Tiempo Visual |
| `Shift + Alt + F` | Formatear archivo completo |
| `Ctrl + \`` | Abrir/Cerrar Terminal |
| `Tab` | (Al escribir) Auto-formatear línea |
| `Ctrl + Shift + S` | Detener generación de IA |

---

## 🏗️ Arquitectura del Proyecto

```text
NVCode/
├── src/
│   ├── main/
│   │   ├── main.js        # Proceso Principal: IPC, Gestión de IA, Terminal, Servidores.
│   │   └── preload.js     # Puente seguro Node.js ↔ Renderer
│   └── renderer/
│       ├── state.js       # Estado global reactivo y autoguardado.
│       ├── components/
│       │   ├── ai-agent.js  # El corazón de la IA: ReAct Loop y herramientas.
│       │   ├── MonacoEditor.js # Editor core con inyección de diffs.
│       │   └── ThemeManager.js # Gestión dinámica de temas (Oscuro/Claro/Contraste).
│       └── utils/
│           ├── markdown.js  # Renderizado de IA con soporte para pensamientos (CoT).
│           └── HistoryManager.js # Motor de Undo/Redo por frases y persistencia.
```

---

