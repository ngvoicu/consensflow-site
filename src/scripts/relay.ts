const TOTAL_STEPS = 6;
// 4.65 s total one-shot sequence from Backlog (1) to Finished (6).
const STEP_DELAYS_MS = [850, 900, 950, 1050, 900] as const;

function initRelay(root: HTMLElement): void {
  const controls = root.querySelector<HTMLElement>("[data-relay-controls]");
  const prev = root.querySelector<HTMLButtonElement>("[data-relay-prev]");
  const next = root.querySelector<HTMLButtonElement>("[data-relay-next]");
  const replay = root.querySelector<HTMLButtonElement>("[data-relay-replay]");
  const counter = root.querySelector<HTMLElement>("[data-relay-counter]");
  const live = root.querySelector<HTMLElement>("[data-relay-live]");
  const items = [...root.querySelectorAll<HTMLElement>("[data-relay-step]")];
  if (!controls || !prev || !next || !replay || !counter || items.length !== TOTAL_STEPS) return;

  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let step = 1;
  let timer = 0;
  let inView = false;
  let hasPlayed = false;
  let playing = false;

  const stopTimer = (): void => {
    window.clearTimeout(timer);
    timer = 0;
  };

  const render = (announce: boolean): void => {
    root.dataset.step = String(step);
    prev.disabled = step <= 1;
    next.disabled = step >= TOTAL_STEPS;
    counter.textContent = `Step ${step} of ${TOTAL_STEPS}`;
    for (const item of items) {
      if (Number(item.dataset.relayStep) === step) {
        item.setAttribute("aria-current", "step");
        if (announce && live) live.textContent = item.dataset.relayCaption ?? "";
      } else {
        item.removeAttribute("aria-current");
      }
    }
  };

  const scheduleNext = (): void => {
    stopTimer();
    if (!playing || !inView || document.hidden || reduced.matches) return;
    const delay = STEP_DELAYS_MS[step - 1];
    if (delay === undefined) {
      playing = false;
      return;
    }
    timer = window.setTimeout(() => {
      if (!playing || !inView || document.hidden) return;
      step += 1;
      render(true);
      if (step < TOTAL_STEPS) scheduleNext();
      else playing = false;
    }, delay);
  };

  const setStatic = (): void => {
    playing = false;
    stopTimer();
    delete root.dataset.relayState;
    root.dataset.step = String(TOTAL_STEPS);
    controls.hidden = true;
    for (const item of items) item.removeAttribute("aria-current");
    if (live) live.textContent = "";
  };

  const setInteractive = (): void => {
    root.dataset.relayState = "ready";
    controls.hidden = false;
    step = hasPlayed ? step : 1;
    render(false);
    if (inView && !hasPlayed) {
      hasPlayed = true;
      playing = true;
      scheduleNext();
    }
  };

  const stepBy = (delta: number): void => {
    hasPlayed = true;
    playing = false;
    stopTimer();
    const target = Math.min(TOTAL_STEPS, Math.max(1, step + delta));
    if (target === step) return;
    step = target;
    render(true);
  };

  prev.addEventListener("click", () => stepBy(-1));
  next.addEventListener("click", () => stepBy(1));
  replay.addEventListener("click", () => {
    hasPlayed = true;
    playing = true;
    stopTimer();
    step = 1;
    render(true);
    scheduleNext();
  });

  if ("IntersectionObserver" in window) {
    const observer = new IntersectionObserver(
      (entries) => {
        inView = entries.some((entry) => entry.isIntersecting);
        if (inView) {
          if (!reduced.matches && !hasPlayed) {
            hasPlayed = true;
            playing = true;
          }
          scheduleNext();
        } else {
          stopTimer();
        }
      },
      { threshold: 0.35 },
    );
    observer.observe(root);
  } else {
    inView = true;
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopTimer();
    else scheduleNext();
  });

  const syncMode = (): void => {
    if (reduced.matches) setStatic();
    else setInteractive();
  };

  reduced.addEventListener("change", syncMode);
  syncMode();
}

for (const relay of document.querySelectorAll<HTMLElement>("[data-relay]")) {
  initRelay(relay);
}
