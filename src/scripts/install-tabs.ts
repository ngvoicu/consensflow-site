type OsKey = "unix" | "windows";

interface NavigatorWithUAData extends Navigator {
  userAgentData?: { platform?: string };
}

function detectOs(): OsKey {
  const nav = navigator as NavigatorWithUAData;
  const hint = nav.userAgentData?.platform || nav.platform || nav.userAgent || "";
  return /win/i.test(hint) ? "windows" : "unix";
}

function selectNodeText(node: Element): void {
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = window.getSelection();
  if (!selection) return;
  selection.removeAllRanges();
  selection.addRange(range);
}

function initInstallBlock(root: HTMLElement): void {
  const tablist = root.querySelector<HTMLElement>("[data-install-tablist]");
  const tabs = [...root.querySelectorAll<HTMLButtonElement>("[data-install-tab]")];
  const panels = [...root.querySelectorAll<HTMLElement>("[data-install-panel]")];
  const status = root.querySelector<HTMLElement>("[data-install-status]");
  if (!tablist || tabs.length === 0 || panels.length === 0) return;

  const activate = (key: string, focusTab: boolean): void => {
    for (const tab of tabs) {
      const selected = tab.dataset.installTab === key;
      tab.setAttribute("aria-selected", selected ? "true" : "false");
      tab.tabIndex = selected ? 0 : -1;
      if (selected && focusTab) tab.focus();
    }
    for (const panel of panels) {
      const active = panel.dataset.installPanel === key;
      if (active) {
        panel.removeAttribute("hidden");
      } else {
        panel.setAttribute("hidden", "until-found");
      }
    }
  };

  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      const key = tab.dataset.installTab;
      if (key) activate(key, false);
    });
    tab.addEventListener("keydown", (event) => {
      const index = tabs.indexOf(tab);
      let next = -1;
      if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
      else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = tabs.length - 1;
      if (next < 0) return;
      event.preventDefault();
      const targetKey = tabs[next]?.dataset.installTab;
      if (targetKey) activate(targetKey, true);
    });
  }

  for (const panel of panels) {
    panel.addEventListener("beforematch", () => {
      const key = panel.dataset.installPanel;
      if (key) activate(key, false);
    });
  }

  const announce = (message: string): void => {
    if (!status) return;
    status.textContent = "";
    window.setTimeout(() => {
      status.textContent = message;
    }, 16);
  };

  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-copy-target]")) {
    const key = button.dataset.copyTarget;
    const code = key ? root.querySelector<HTMLElement>(`[data-install-code="${key}"]`) : null;
    if (!code) continue;

    let timer = 0;
    const finish = (word: string, note: string): void => {
      button.textContent = word;
      announce(note);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        button.textContent = "Copy";
      }, 1800);
    };

    button.hidden = false;
    button.addEventListener("click", () => {
      const text = code.textContent?.trim() ?? "";
      const label = button.dataset.copyLabel ?? "install command";
      const fallback = (): void => {
        selectNodeText(code);
        finish("Selected", `Selected ${label} for copying.`);
      };
      if (!navigator.clipboard?.writeText) {
        fallback();
        return;
      }
      navigator.clipboard.writeText(text).then(
        () => finish("Copied", `Copied ${label}.`),
        fallback,
      );
    });
  }

  root.dataset.installReady = "true";
  tablist.hidden = false;
  activate(detectOs(), false);
}

for (const block of document.querySelectorAll<HTMLElement>("[data-install]")) {
  initInstallBlock(block);
}
