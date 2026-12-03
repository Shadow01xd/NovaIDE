// Coalesce streaming updates into the next display frame. Completion and abort
// can synchronously flush/cancel so a queued repaint never overwrites final UI.
export function createFrameBatcher(callback, {
  requestFrame = (render) => window.requestAnimationFrame(render),
  cancelFrame = (frame) => window.cancelAnimationFrame(frame),
} = {}) {
  let frame = null;
  let queued = false;
  let latest;

  const render = (timestamp) => {
    frame = null;
    if (!queued) return;
    const value = latest;
    queued = false;
    latest = undefined;
    callback(value, timestamp);
  };

  return {
    schedule(value) {
      latest = value;
      queued = true;
      if (frame === null) frame = requestFrame(render);
    },
    flush() {
      if (frame !== null) cancelFrame(frame);
      render();
    },
    cancel() {
      if (frame !== null) cancelFrame(frame);
      frame = null;
      queued = false;
      latest = undefined;
    },
  };
}
